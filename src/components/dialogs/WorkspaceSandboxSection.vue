<template>
  <section class="sandbox-section" data-testid="sandbox-section">
    <label
      class="sandbox-option"
      :title="
        automation
          ? 'Runs this automation’s agents in an isolated environment.'
          : task
            ? 'Runs the Worker and Judge of this task in an isolated environment.'
            : 'Runs this workspace\'s agent tabs, and the Worker and Judge of its tasks, in an isolated environment.'
      "
    >
      <input v-model="enabled" type="checkbox" data-testid="sandbox-checkbox" :disabled="locked || forced" />
      {{ task || automation ? "Run in isolation" : "Work in isolation" }}
      <span class="sandbox-hint">
        <template v-if="automation">
          Agents cannot read your home folder or other drives, and reach the network only through strIDEterm. A run that
          cannot start isolated does not start.
          <template v-if="forced"> Isolation is required for this workspace.</template>
        </template>
        <template v-else-if="task">
          The Worker and Judge run isolated: they cannot read your home folder or other drives, and reach the network
          only through strIDEterm. A task that cannot start isolated does not start at all.
          <template v-if="forced"> The workspace is isolated, so its tasks always are.</template>
        </template>
        <template v-else>
          Agent tabs of this workspace run isolated: they cannot read your home folder or other drives, and reach the
          network only through strIDEterm. Agent tabs are restarted to apply it; a tab that cannot start isolated does
          not start at all.
        </template>
        <template v-if="locked"> Desktop only — change it in the desktop app.</template>
      </span>
    </label>

    <div v-if="showHostCommands" class="sandbox-section__hosts" data-testid="sandbox-host-commands">
      <strong>Host commands</strong>
      <p class="sandbox-section__muted">
        Run a tool outside isolation, with your rights and sign-ins; the agent calls it by name and only sees its
        output. Recommended for tools that keep their own passwords.
        <template v-if="locked"> Desktop only — change it in the desktop app.</template>
      </p>
      <details class="disclosure sandbox-section__how">
        <summary>How host commands work</summary>
        <p class="sandbox-section__muted">
          Commands listed here run outside isolation, on this machine, with your full rights and your environment (your
          keychain and sign-ins included). The agent gets only what they print, so passwords stay out of the sandbox.
          Anything the command can do, the agent can make it do: a shell or another launcher (env, sudo, cmd, xargs…) is
          refused, and an interpreter (node, python…) needs the absolute path of an existing script as its first fixed
          argument. Blocked arguments are a convenience, not a security boundary. Tasks and automations of this
          workspace get the same commands. Agent tabs pick changes up when they restart.
        </p>
      </details>
      <div
        v-for="(command, index) in hostCommands"
        :key="index"
        class="sandbox-section__host"
        data-testid="sandbox-host-row"
      >
        <label>
          <span>Name</span>
          <input
            type="text"
            :value="command.name"
            :disabled="locked"
            placeholder="e.g. mytool"
            data-testid="sandbox-host-name"
            @input="updateHostCommand(index, { name: ($event.target as HTMLInputElement).value.trim() })"
          />
        </label>
        <label>
          <span>Program</span>
          <input
            type="text"
            :value="command.program"
            :disabled="locked"
            placeholder="e.g. node or /usr/local/bin/mytool"
            data-testid="sandbox-host-program"
            @input="updateHostCommand(index, { program: ($event.target as HTMLInputElement).value.trim() })"
          />
        </label>
        <label>
          <span>Fixed arguments</span>
          <textarea
            rows="2"
            :value="lineText(index, 'fixed', command.fixedArgs)"
            :disabled="locked"
            placeholder="one per line, e.g. /path/to/cli.js"
            data-testid="sandbox-host-fixed"
            @input="editLines(index, 'fixed', ($event.target as HTMLTextAreaElement).value)"
          />
        </label>
        <label>
          <span>Blocked arguments</span>
          <textarea
            rows="2"
            :value="lineText(index, 'blocked', command.blockedArgs)"
            :disabled="locked"
            placeholder="one per line, e.g. secret"
            data-testid="sandbox-host-blocked"
            @input="editLines(index, 'blocked', ($event.target as HTMLTextAreaElement).value)"
          />
        </label>
        <button
          v-if="!locked"
          type="button"
          class="button button--ghost button--small"
          data-testid="sandbox-host-remove"
          @click="removeHostCommand(index)"
        >
          Remove
        </button>
      </div>
      <p v-if="hostCommandError" class="sandbox-section__error" role="alert" data-testid="sandbox-host-error">
        {{ hostCommandError }}
      </p>
      <button
        v-if="!locked"
        type="button"
        class="button button--ghost button--small"
        data-testid="sandbox-host-add"
        :disabled="hostCommands.length >= SANDBOX_MAX_HOST_COMMANDS"
        @click="addHostCommand"
      >
        Add host command
      </button>
    </div>

    <label v-if="enabled && !task && !automation" class="sandbox-option" data-testid="sandbox-keychain-option">
      <input
        v-model="keychainRead"
        type="checkbox"
        data-testid="sandbox-keychain-checkbox"
        :disabled="locked || !keychainSupported"
      />
      Let isolated agents read the Keychain (fallback)
      <span class="sandbox-hint">
        Fallback for a tool that keeps passwords in the macOS Keychain and cannot run as a host command. Read-only, but
        agents in this workspace can read every Keychain item macOS gives out without asking, your agent sign-in
        included.
        <template v-if="locked"> Desktop only — change it in the desktop app.</template>
        <span v-else-if="keychainUnsupportedReason" data-testid="sandbox-keychain-reason">
          {{ keychainUnsupportedReason }}
        </span>
      </span>
    </label>

    <details v-if="enabled" class="disclosure sandbox-section__details" :open="status?.ready === false">
      <summary class="sandbox-section__summary">
        Isolation details
        <span
          class="sandbox-section__readiness"
          :class="{ 'sandbox-section__readiness--missing': status?.ready === false }"
        >
          {{ loading ? "Checking…" : status?.ready ? "Ready" : status ? "Setup required" : "" }}
        </span>
      </summary>
      <div class="sandbox-section__not-protected" data-testid="sandbox-not-protected">
        <strong>Not protected by isolation</strong>
        <ul>
          <li v-for="line in notProtected" :key="line">{{ line }}</li>
        </ul>
      </div>

      <div v-if="!locked" class="sandbox-section__status" data-testid="sandbox-status">
        <p v-if="loading" class="sandbox-section__muted">Checking this machine…</p>
        <template v-else-if="status">
          <ul class="sandbox-section__checks">
            <li
              v-for="item in status.prerequisites"
              :key="item.id"
              :class="{ 'sandbox-section__check--missing': !item.ok }"
            >
              <span aria-hidden="true">{{ item.ok ? "✓" : "✗" }}</span>
              {{ item.label }}
              <small v-if="item.detail">— {{ item.detail }}</small>
            </li>
          </ul>
          <p v-if="status.agents?.length" class="sandbox-section__muted"><strong>Agents</strong></p>
          <ul v-if="status.agents?.length" class="sandbox-section__checks" data-testid="sandbox-agents">
            <li
              v-for="agent in status.agents"
              :key="agent.id"
              :class="{ 'sandbox-section__check--missing': !agent.ok }"
            >
              <span aria-hidden="true">{{ agent.ok ? "✓" : "✗" }}</span>
              {{ agent.id }}
              <small v-if="agent.detail">— {{ agent.detail }}</small>
            </li>
          </ul>
          <p v-for="note in status.notes" :key="note" class="sandbox-section__muted">{{ note }}</p>
          <div v-if="slowDrive" class="sandbox-section__muted" data-testid="sandbox-slow-drive">
            <p>
              This workspace is on a Windows drive, which WSL reaches through a slower file system. A workspace stored
              inside WSL is faster.
            </p>
            <button
              v-if="!task && api?.browseDirectory"
              type="button"
              class="button button--ghost"
              data-testid="sandbox-choose-wsl"
              @click="chooseWslFolder"
            >
              Choose a folder inside WSL…
            </button>
          </div>
          <p v-if="status.gateway === 'unavailable' && status.gatewayDetail" class="sandbox-section__muted">
            {{ status.gatewayDetail }}
          </p>
          <div v-if="!status.ready" class="sandbox-section__install">
            <p>
              The sandbox cannot start until the missing parts are installed.
              <template v-if="canInstall">strIDEterm can install them after you confirm.</template>
            </p>
            <button
              v-if="canInstall"
              type="button"
              class="button"
              data-testid="sandbox-install"
              :disabled="installing"
              @click="install"
            >
              {{ installing ? "Installing…" : "Install missing parts" }}
            </button>
          </div>
          <p v-else class="sandbox-section__ready" data-testid="sandbox-ready">Ready: isolated tabs can start.</p>
          <pre v-if="installLog.length" class="sandbox-section__log" data-testid="sandbox-install-log">{{
            installLog.join("\n")
          }}</pre>
          <div v-if="manual.length" class="sandbox-section__manual" data-testid="sandbox-manual">
            <p>Run these yourself, then check again:</p>
            <pre>{{ manual.join("\n") }}</pre>
          </div>
          <button type="button" class="button button--ghost" :disabled="loading || installing" @click="refresh(true)">
            Check again
          </button>
        </template>
      </div>
    </details>

    <div v-if="enabled && workspaceId" class="sandbox-section__domains" data-testid="sandbox-domains">
      <strong>Network destinations</strong>
      <p class="sandbox-section__muted">
        Changes apply immediately. A tab keeps an earlier answer about a host until it restarts.
        <template v-if="locked"> Desktop only — change the rules in the desktop app.</template>
      </p>
      <p v-if="!destinations.length" class="sandbox-section__muted" data-testid="sandbox-domains-empty">
        <template v-if="locked">No destination has a rule yet.</template>
        <template v-else>
          No destinations yet. When an isolated tab tries to reach a host that has no rule, you are asked, and it
          appears here.
        </template>
      </p>
      <ul v-else class="sandbox-dest">
        <li v-for="entry in destinations" :key="entry.destination" data-testid="sandbox-destination-row">
          <code class="sandbox-dest__host" :title="entry.destination">{{ entry.destination }}</code>
          <span class="sandbox-dest__state">
            <span class="sandbox-section__rule">{{ RULE_LABEL[entry.rule] }}</span>
            <template v-if="entry.count !== null"> · {{ entry.count }}× since start</template>
            <template v-if="entry.pending"> · waiting for your answer</template>
          </span>
          <span v-if="!locked" class="sandbox-dest__rules" role="group" :aria-label="`Rule for ${entry.destination}`">
            <button
              v-for="option in RULE_OPTIONS"
              :key="option.rule"
              type="button"
              class="button button--ghost button--small"
              :class="{ 'sandbox-dest__rule--on': entry.rule === option.rule }"
              :data-testid="`sandbox-rule-${option.rule}`"
              :aria-label="`${option.aria}: ${entry.destination}`"
              :aria-pressed="entry.rule === option.rule"
              :disabled="ruleBusy"
              @click="entry.rule !== option.rule && setRule(entry, option.rule)"
            >
              {{ option.label }}
            </button>
          </span>
        </li>
      </ul>
    </div>
    <p
      v-else-if="enabled && !task && !automation"
      class="sandbox-section__muted sandbox-section__domains"
      data-testid="sandbox-domains-later"
    >
      Rules for network destinations can be set once the workspace exists.
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { apiKey } from "../../types/keys.js";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import type { Transport } from "../../transport.js";
import {
  SANDBOX_HOST_COMMANDS_NOT_PROTECTED,
  SANDBOX_MAX_HOST_COMMANDS,
  SANDBOX_NOT_PROTECTED,
  isBlankSandboxHostCommand,
  validateSandboxHostCommands,
  type SandboxHostCommand,
  type SandboxDestinationEntry,
  type SandboxDestinationRule,
  type SandboxStatus,
} from "../../../electron/shared/sandbox.js";
import { windowsPathToWsl } from "../../../electron/shared/wsl-paths.js";
import { pickPath } from "../../lib/pick-path.js";

const props = defineProps<{
  locked: boolean;
  workspacePath?: string;
  /** The switch belongs to a new task: it can add isolation but never remove its workspace's. */
  task?: boolean;
  /** Uses automation-specific copy for single agents and Worker + Judge runs. */
  automation?: boolean;
  /** The workspace whose network destinations are listed; absent while it is being created. */
  workspaceId?: string;
  /** The switch is on and cannot be turned off. */
  forced?: boolean;
}>();
const emit = defineEmits<{ "update:workspacePath": [path: string] }>();
const enabled = defineModel<boolean>("enabled", { default: false });
const keychainRead = defineModel<boolean>("keychainRead", { default: false });
const hostCommands = defineModel<SandboxHostCommand[]>("hostCommands", { default: () => [] });

const RULE_LABEL: Record<SandboxDestinationRule, string> = {
  allow: "Always allowed",
  block: "Always denied",
  ask: "Asks each time",
};
const RULE_OPTIONS: Array<{ rule: SandboxDestinationRule; label: string; aria: string }> = [
  { rule: "allow", label: "Allow", aria: "Always allow" },
  { rule: "block", label: "Deny", aria: "Always deny" },
  { rule: "ask", label: "Ask", aria: "Ask each time" },
];

const api = inject<Transport>(apiKey);
const status = ref<SandboxStatus | null>(null);
const loading = ref(false);
const installing = ref(false);
const installLog = ref<string[]>([]);
const manual = ref<string[]>([]);
const loadedDestinations = ref<SandboxDestinationEntry[]>([]);
const ruleBusy = ref(false);
const appStore = useAppStore();

const storedWorkspace = computed(() =>
  appStore.payload?.appState?.workspaces?.find((item) => item.id === props.workspaceId),
);
// A remote client cannot ask the machine, so it shows the stored lists as they are.
const storedEntries = computed<SandboxDestinationEntry[]>(() => [
  ...(storedWorkspace.value?.sandboxAllowedDomains ?? []).map((destination) => entryOf(destination, "allow")),
  ...(storedWorkspace.value?.sandboxBlockedDomains ?? []).map((destination) => entryOf(destination, "block")),
]);
const destinations = computed(() => (props.locked ? storedEntries.value : loadedDestinations.value));

function entryOf(destination: string, rule: SandboxDestinationRule): SandboxDestinationEntry {
  return { destination, rule, count: null, lastAt: null, pending: false };
}

// A workspace under \wsl$ names its distro; the checks and the install then run there.
const mappedPath = computed(() => windowsPathToWsl(props.workspacePath || ""));
const distroRequest = computed(() => (mappedPath.value?.distro ? { distro: mappedPath.value.distro } : {}));
const slowDrive = computed(() => status.value?.platform === "win32" && mappedPath.value?.windowsDrive === true);

// Only a native macOS sandbox can reach the Keychain. The status is fetched at the desktop only, so a remote client
// (locked) never learns the platform and shows the control disabled for being desktop-only.
const keychainSupported = computed(() => status.value?.platform === "darwin");
const keychainUnsupportedReason = computed(() => {
  if (status.value?.platform === "linux")
    return "Not available on Linux: the Secret Service is reached over D-Bus, which would let agents leave the sandbox.";
  if (status.value?.platform === "win32")
    return "Not available in WSL: the Windows Credential Manager cannot be reached from there.";
  return "";
});
const notProtected = computed(() => [
  ...SANDBOX_NOT_PROTECTED,
  ...(keychainRead.value && !props.task && !props.automation
    ? ["Keychain items macOS gives out without asking: this workspace lets agents read the Keychain."]
    : []),
  ...(showHostCommands.value && hostCommands.value.length > 0 ? [SANDBOX_HOST_COMMANDS_NOT_PROTECTED] : []),
]);

const showHostCommands = computed(() => enabled.value && !props.task && !props.automation);
const hostCommandError = computed(() =>
  validateSandboxHostCommands(
    hostCommands.value.filter((item) => !isBlankSandboxHostCommand(item)),
    status.value?.platform,
  ),
);
// What the user is typing in a line box: a trailing newline is not an argument yet, so the text is kept as typed
// and the list is derived from it. Cleared for a row when it is removed.
const typed = ref<Record<string, string>>({});
const hostLines = (items: string[]) => items.join("\n");
// A pasted path often carries a stray space at either end; an argument that needs one is not worth the confusion.
const splitLines = (text: string) =>
  text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
const lineText = (index: number, field: "fixed" | "blocked", items: string[]) =>
  typed.value[`${index}:${field}`] ?? hostLines(items);
function editLines(index: number, field: "fixed" | "blocked", text: string) {
  typed.value = { ...typed.value, [`${index}:${field}`]: text };
  updateHostCommand(index, field === "fixed" ? { fixedArgs: splitLines(text) } : { blockedArgs: splitLines(text) });
}

function updateHostCommand(index: number, change: Partial<SandboxHostCommand>) {
  hostCommands.value = hostCommands.value.map((item, at) => (at === index ? { ...item, ...change } : item));
}
function addHostCommand() {
  if (hostCommands.value.length >= SANDBOX_MAX_HOST_COMMANDS) return;
  hostCommands.value = [...hostCommands.value, { name: "", program: "", fixedArgs: [], blockedArgs: [] }];
}
function removeHostCommand(index: number) {
  typed.value = {};
  hostCommands.value = hostCommands.value.filter((_, at) => at !== index);
}

const canInstall = computed(() => status.value?.prerequisites.some((item) => !item.ok && item.installable) === true);

async function refresh(force = false) {
  if (props.locked || !api?.getSandboxStatus) return;
  loading.value = true;
  try {
    status.value = await api.getSandboxStatus({ force, ...distroRequest.value });
  } catch (error) {
    useNotificationStore().showError("Could not check the sandbox prerequisites", error);
  } finally {
    loading.value = false;
  }
}

async function install() {
  if (!api?.installSandboxPrerequisites || installing.value) return;
  installing.value = true;
  installLog.value = [];
  manual.value = [];
  try {
    const result = await api.installSandboxPrerequisites({ ...distroRequest.value });
    status.value = result.status;
    installLog.value = result.log;
    manual.value = result.manual;
    if (result.failed)
      useNotificationStore().showError("Installing the sandbox prerequisites failed", result.log.join("\n"));
  } catch (error) {
    useNotificationStore().showError("Installing the sandbox prerequisites failed", error);
  } finally {
    installing.value = false;
  }
}

// Starts the folder picker in the distro's home: the bare \\wsl.localhost is no folder the Windows dialog can open.
async function chooseWslFolder() {
  const browseDirectory = api?.browseDirectory;
  if (!browseDirectory) return;
  const selected = await pickPath(() => browseDirectory(status.value?.wslHome));
  if (!selected) return;
  if (!windowsPathToWsl(selected)?.distro) {
    useNotificationStore().showError(
      "That folder is not inside WSL",
      "Choose a folder under a WSL distribution (\\\\wsl.localhost\\<distro>\\…) so the sandbox can use it directly.",
    );
    return;
  }
  emit("update:workspacePath", selected);
}

// The checks and the install run in the distro the workspace lives in, so a new folder means a new answer.
watch(
  () => mappedPath.value?.distro,
  () => {
    if (enabled.value) void refresh(true);
  },
);

// Also fires when the switch is turned on from outside (a new task whose workspace is isolated).
watch(enabled, (on) => {
  if (on && !status.value && !loading.value) void refresh();
});

let loadToken = 0;
async function loadDestinations() {
  if (props.locked || !enabled.value || !props.workspaceId || !api?.listSandboxDestinations) return;
  const token = (loadToken += 1);
  try {
    const list = await api.listSandboxDestinations({ workspaceId: props.workspaceId });
    if (token === loadToken) loadedDestinations.value = list;
  } catch (error) {
    useNotificationStore().showError("Could not load the network destinations", error);
  }
}

async function setRule(entry: SandboxDestinationEntry, rule: SandboxDestinationRule) {
  if (!api?.setSandboxDestinationRule || !props.workspaceId || ruleBusy.value) return;
  ruleBusy.value = true;
  try {
    await api.setSandboxDestinationRule({ workspaceId: props.workspaceId, destination: entry.destination, rule });
  } catch (error) {
    useNotificationStore().showError(`Could not change the rule for ${entry.destination}`, error);
  } finally {
    ruleBusy.value = false;
  }
  await loadDestinations();
}

// A new question, an answer, or a change of the stored lists (from another window) changes what the list shows.
const unsubscribe = [
  api?.onSandboxDenied?.(() => void loadDestinations()),
  api?.onSandboxDeniedSettled?.(() => void loadDestinations()),
];
watch(
  () => [storedWorkspace.value?.sandboxAllowedDomains, storedWorkspace.value?.sandboxBlockedDomains],
  () => void loadDestinations(),
);
watch([enabled, () => props.workspaceId], () => void loadDestinations());

onMounted(() => {
  if (enabled.value) void refresh();
  void loadDestinations();
});
onBeforeUnmount(() => {
  for (const off of unsubscribe) off?.();
});
</script>

<style scoped>
.sandbox-section {
  display: grid;
  gap: 8px;
}
.sandbox-section__details {
  display: block;
  padding-top: 8px;
  border-top: 1px solid var(--border);
}
.sandbox-section__summary {
  color: var(--muted);
  font-size: 12px;
  cursor: pointer;
}
.sandbox-section__readiness {
  margin-left: 8px;
  color: var(--text);
}
.sandbox-section__readiness--missing {
  color: var(--danger);
}
.sandbox-section__details > div {
  margin: 12px 0 0;
}
.sandbox-section__details .button {
  padding: 4px 8px;
  font-size: 12px;
}
.sandbox-option {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  font-size: 13px;
}
.sandbox-option input[type="checkbox"] {
  width: auto;
  flex: none;
  margin: 0;
}
/* Undo the global `label span` field-caption style (overlay.css). */
.sandbox-hint {
  flex-basis: 100%;
  font-size: 11px;
  text-transform: none;
  letter-spacing: normal;
  color: var(--muted);
}
.sandbox-section__hosts {
  display: grid;
  gap: 6px;
  margin-left: 24px;
  font-size: 12px;
  color: var(--muted);
}
.sandbox-section__how summary {
  cursor: pointer;
}
.sandbox-section__how p {
  margin-top: 4px;
}
.sandbox-section__host {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
  padding: 8px;
  position: relative;
  border: 1px solid var(--border);
  border-radius: 4px;
}
.sandbox-section__host label {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.sandbox-section__host > .button {
  grid-column: 1 / -1;
  justify-self: end;
}
@media (max-width: 560px) {
  .sandbox-section__host {
    grid-template-columns: 1fr;
  }
}
.sandbox-section__error {
  margin: 0;
  color: var(--danger);
}
.sandbox-section__not-protected,
.sandbox-section__status,
.sandbox-section__domains {
  display: grid;
  gap: 6px;
  margin-left: 24px;
  font-size: 12px;
  color: var(--muted);
}
.sandbox-section .button {
  justify-self: start;
}
.sandbox-section__not-protected ul,
.sandbox-section__domains ul,
.sandbox-section__checks {
  margin: 0;
  padding-left: 18px;
}
.sandbox-section__checks {
  list-style: none;
  padding-left: 0;
}
.sandbox-section__check--missing {
  color: var(--danger, var(--text));
}
.sandbox-section__muted {
  margin: 0;
}
.sandbox-section__ready {
  margin: 0;
  color: var(--text);
}
.sandbox-section__log,
.sandbox-section__manual pre {
  margin: 0;
  max-height: 160px;
  overflow: auto;
  padding: 6px 8px;
  background: rgba(var(--tint), 0.08);
  border-radius: 4px;
  font-size: 11px;
  white-space: pre-wrap;
}
.sandbox-section__domains ul.sandbox-dest {
  list-style: none;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 4px;
}
.sandbox-dest li {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
  align-items: center;
  gap: 4px 12px;
  padding: 6px 8px;
}
.sandbox-dest li + li {
  border-top: 1px solid var(--border);
}
.sandbox-dest__host {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.sandbox-dest__state {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.sandbox-section__rule {
  color: var(--text);
}
.sandbox-dest__rules {
  display: inline-flex;
  justify-self: end;
}
.sandbox-section__domains .sandbox-dest__rules .button {
  flex-shrink: 0;
  padding: 2px 10px;
  font-size: 12px;
  border-radius: 0;
}
.sandbox-dest__rules .button:first-child {
  border-radius: 4px 0 0 4px;
}
.sandbox-dest__rules .button:last-child {
  border-radius: 0 4px 4px 0;
}
.sandbox-dest__rules .button + .button {
  margin-left: -1px;
}
.sandbox-section__domains .sandbox-dest__rules .sandbox-dest__rule--on {
  background: rgba(var(--tint), 0.18);
  color: var(--text);
  font-weight: 600;
}
@media (max-width: 560px) {
  .sandbox-dest li {
    grid-template-columns: minmax(0, 1fr);
  }
  .sandbox-dest__rules {
    justify-self: start;
  }
}
</style>
