<template>
  <div ref="root" class="source" @keydown="onKeydown" @focusout="onFocusOut">
    <button
      ref="trigger"
      type="button"
      class="source__trigger fcp__drive-btn"
      :aria-expanded="open"
      :aria-label="`Choose file source, current source: ${label}`"
      :aria-controls="id"
      :title="
        isMobileViewport ? `Choose file source · ${label}` : `Choose file source · ${label} · Alt+F1 left, Alt+F2 right`
      "
      @click="toggle"
    >
      <component :is="sourceIcon" :size="13" aria-hidden="true" />
      <span>{{ label }}</span>
      <ChevronDown :size="12" aria-hidden="true" />
    </button>
    <div v-if="open" :id="id" class="source__options" role="group" aria-label="File sources">
      <button type="button" class="source__option" @click="chooseLocal('choose-workspace')">
        <House :size="14" aria-hidden="true" /> Workspace
      </button>
      <button v-if="showDrive" type="button" class="source__option" @click="chooseLocal('choose-drive')">
        <HardDrive :size="14" aria-hidden="true" /> Local drive
      </button>
      <template v-if="tabs.length">
        <div class="source__heading">Open SSH and SFTP tabs</div>
        <button
          v-for="tab in tabs"
          :key="`${tab.workspaceId}:${tab.panelId}`"
          type="button"
          class="source__option"
          :title="tab.detail"
          @click="chooseSsh(tab)"
        >
          <Terminal :size="14" aria-hidden="true" /> <span>{{ tab.label }}</span>
        </button>
      </template>
      <template v-if="canCreate && hosts.length">
        <div class="source__heading">Saved Built-in SSH hosts</div>
        <button
          v-for="host in hosts"
          :key="host.id"
          type="button"
          class="source__option"
          :title="host.host"
          :disabled="connecting"
          @click="chooseHost(host.id, host.name || host.host)"
        >
          <Server :size="14" aria-hidden="true" /> <span>{{ host.name || host.host }}</span>
        </button>
      </template>
      <button v-if="canCreate" type="button" class="source__option" :disabled="connecting" @click="newConnection">
        <Plus :size="14" aria-hidden="true" /> New SSH connection…
      </button>
      <p v-if="error" class="source__error" role="alert">{{ error }}</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { isMobileViewport } from "../../../composables/useIsNarrow.js";
import { ChevronDown, HardDrive, House, Plus, Server, Terminal } from "@lucide/vue";
import { computed, nextTick, ref, useId } from "vue";
import { APP_CONFIG } from "../../../../config/app-config.js";
import { resolveSshLaunchVia } from "../../../../electron/shared/ssh-connection.js";
import type { WorkspaceState } from "../../../../electron/shared/types/state.js";
import { useDismissable } from "../../../composables/useDismissable.js";
import { useAppStore } from "../../../stores/app.js";
import { useSshStore } from "../../../stores/ssh.js";
import { isPeerWindow } from "../../../window-backend.js";
import type { CommanderSourceKind, CommanderSshTarget } from "./commander-source.js";

const props = defineProps<{
  label: string;
  kind: CommanderSourceKind;
  showDrive?: boolean;
  workspaceId?: string;
}>();
const emit = defineEmits<{
  "choose-workspace": [];
  "choose-drive": [];
  "choose-ssh": [target: CommanderSshTarget];
}>();

const app = useAppStore();
const ssh = useSshStore();
const id = useId();
const root = ref<HTMLElement | null>(null);
const trigger = ref<HTMLButtonElement | null>(null);
const open = ref(false);
const connecting = ref(false);
const error = ref("");
const icons = { workspace: House, drive: HardDrive, ssh: Server };
const sourceIcon = computed(() => icons[props.kind]);
const workspaces = computed(() => app.filteredWorkspaces as WorkspaceState[]);
const active = computed(() => app.activeWorkspace as WorkspaceState | null);
const workspaceId = computed(() => props.workspaceId || active.value?.id || "");
const owner = computed(() =>
  active.value?.id === workspaceId.value ? active.value : workspaces.value.find(({ id }) => id === workspaceId.value),
);
const canUseSsh = computed(
  () => !!owner.value && !owner.value.sandboxEnabled && !app.isRemoteTransport && !isPeerWindow(),
);
const canCreate = computed(
  () =>
    canUseSsh.value &&
    !!active.value &&
    active.value.id === workspaceId.value &&
    ["terminal", "task"].includes(active.value.kind) &&
    (active.value.profileId || "default") === (app.myActiveProfileId || "default"),
);

function builtIn(launchVia: unknown) {
  return (
    resolveSshLaunchVia(
      launchVia,
      app.payload?.appState?.settings?.ssh?.defaultLaunchVia,
      APP_CONFIG.ssh.defaultLaunchVia,
    ) === "ssh2"
  );
}

const hosts = computed(() => ssh.hosts.filter((host) => builtIn(host.advanced?.launchVia)));
const tabs = computed(() =>
  !canUseSsh.value
    ? []
    : (owner.value?.panels ?? []).flatMap((panel) => {
        const launch =
          panel.launch?.kind === "ssh"
            ? panel.launch
            : panel.command === "__sftp__" && !panel.sftp?.sourcePanelId && panel.sftp?.sshInline
              ? panel.sftp
              : null;
        if (!launch) return [];
        const host = launch.sshInline || hosts.value.find(({ id }) => id === launch.sshHostId);
        if (!host || !builtIn(host.advanced?.launchVia)) return [];
        const label = panel.title?.replace(/^Files · /, "") || host.name || host.host;
        return [{ workspaceId: workspaceId.value, panelId: panel.id, label, detail: host.host }];
      }),
);

useDismissable(open, root, { onDismiss: () => close() });

function close(focus = false) {
  if (!open.value) return;
  open.value = false;
  if (focus) trigger.value?.focus();
}

function toggle() {
  if (open.value) close(true);
  else void openSources();
}

async function openSources() {
  error.value = "";
  open.value = true;
  if (canUseSsh.value && !ssh.hosts.length) void ssh.load();
  await nextTick();
  options()[0]?.focus();
}

function options() {
  return Array.from(root.value?.querySelectorAll<HTMLButtonElement>(".source__option:not(:disabled)") ?? []);
}

function onFocusOut(event: FocusEvent) {
  if (event.relatedTarget && !root.value?.contains(event.relatedTarget as Node)) close();
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === "Enter" || event.key === " ") {
    event.stopPropagation();
    return;
  }
  if (!open.value) return;
  if (event.key === "Tab") {
    event.stopPropagation();
    return;
  }
  if (!["Escape", "ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.key === "Escape") {
    close(true);
    return;
  }
  const buttons = options();
  const index = buttons.indexOf(event.target as HTMLButtonElement);
  if (event.key === "Home") buttons[0]?.focus();
  else if (event.key === "End") buttons.at(-1)?.focus();
  else if (event.key === "ArrowDown") buttons[index + 1]?.focus();
  else buttons[index - 1]?.focus();
}

defineExpose({ openSources });

function chooseLocal(event: "choose-workspace" | "choose-drive") {
  close(true);
  if (event === "choose-workspace") emit("choose-workspace");
  else emit("choose-drive");
}

function chooseSsh({ workspaceId, panelId, label }: CommanderSshTarget) {
  close(true);
  emit("choose-ssh", { workspaceId, panelId, label });
}

async function chooseHost(sshHostId: string, label: string) {
  connecting.value = true;
  error.value = "";
  try {
    chooseSsh(await app.getOrCreateSftpSource(workspaceId.value, label, { sshHostId }));
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : String(reason);
  } finally {
    connecting.value = false;
  }
}

function newConnection() {
  const ownerId = workspaceId.value;
  close();
  app.openDialog("EditTabDialog", {
    eyebrow: "File Commander",
    mode: "new",
    presetTabType: "ssh",
    presetSshMode: "quick",
    onCancel: app.closeDialog,
    onConnectFiles: async (
      title: string,
      connection: { sshHostId: string } | { sshInline: Record<string, unknown> },
    ) => {
      chooseSsh(await app.getOrCreateSftpSource(ownerId, title, connection));
    },
  });
}
</script>

<style scoped>
.source {
  position: relative;
  min-width: 0;
  max-width: 60%;
  display: flex;
}
.source__trigger.fcp__drive-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
}
.source__trigger svg,
.source__option svg {
  flex: none;
}
.source__trigger span,
.source__option span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.source__options {
  position: absolute;
  top: calc(100% + 3px);
  left: 0;
  z-index: 20;
  width: min(250px, 84cqw);
  max-height: min(380px, 65vh);
  overflow: auto;
  padding: 3px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--panel-elevated, var(--panel));
  box-shadow: 0 6px 18px rgb(0 0 0 / 35%);
}
.source__option {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 28px;
  padding: 4px 8px;
  border: 0;
  border-radius: 3px;
  background: transparent;
  color: var(--text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.source__option:hover,
.source__option:focus-visible {
  background: var(--border);
}
.source__heading,
.source__error {
  margin: 3px 0 0;
  padding: 4px 8px;
  font-size: 11px;
}
.source__heading {
  border-top: 1px solid var(--border);
  color: var(--muted);
}
.source__error {
  color: var(--danger);
}
@media (pointer: coarse) {
  .source__option {
    min-height: 36px;
  }
}
</style>
