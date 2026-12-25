<template>
  <Teleport to="body">
    <div v-if="store.contextMenu" ref="menuRef" class="context-menu" :style="menuStyle" @click.stop>
      <button
        type="button"
        class="context-menu__item"
        title="Make this tab the active view in the workspace — same as left-clicking it in the tab bar."
        @click="onFocus"
      >
        <span class="context-menu__icon">&#x25C9;</span><span>Focus tab</span>
      </button>

      <template v-if="isTerminal">
        <button
          v-if="hasPersistentPanel"
          type="button"
          class="context-menu__item"
          :title="
            isSshPanel
              ? 'Edit this tab’s title, icon, and startup command (runs after sign-in, replacing the host’s own). Connection settings are in Edit SSH host.'
              : 'Edit this tab’s title, command, icon, and notification override.'
          "
          @click="onEdit"
        >
          <span class="context-menu__icon">&#x270E;</span><span>Edit tab</span>
        </button>
        <button v-if="isSshPanel" type="button" class="context-menu__item" @click="showSshSecurity">
          <span class="context-menu__icon"><Shield :size="15" aria-hidden="true" /></span
          ><span>SSH connection security</span>
        </button>
        <button
          v-if="isSshPanel"
          type="button"
          class="context-menu__item"
          title="Edit the connection of the host this tab uses: address, sign-in, port, jump hosts, and the host’s default startup command. Title, icon, and this tab’s own command are in Edit tab."
          @click="onEditSshHost"
        >
          <span class="context-menu__icon">&#x1F310;</span><span>Edit SSH host</span>
        </button>
        <button
          v-if="isSshPanel"
          type="button"
          class="context-menu__item"
          data-testid="ssh-browse-files"
          :disabled="Boolean(sftpUnsupportedReason)"
          :title="
            sftpUnsupportedReason ||
            'Browse this host’s files over SFTP in a tab of its own: upload, download, rename and delete.'
          "
          @click="onBrowseFiles"
        >
          <span class="context-menu__icon">&#x1F4C2;</span><span>Browse files (SFTP)</span>
        </button>
        <button
          type="button"
          class="context-menu__item"
          title="Open the search bar to find text in this terminal's scrollback (Ctrl/Cmd+F)."
          @click="onFind"
        >
          <span class="context-menu__icon">&#x1F50D;</span><span>Find in terminal</span>
        </button>
        <button
          type="button"
          class="context-menu__item"
          title="Open a snapshot of the visible screen to select and copy its text."
          @click="onSelectText"
        >
          <span class="context-menu__icon" aria-hidden="true">&#x2702;</span><span>Select text</span>
        </button>
        <button
          type="button"
          class="context-menu__item"
          :disabled="!hasCommandOutput"
          :title="
            hasCommandOutput
              ? 'Copy the last completed shell command’s output without the prompt.'
              : 'Requires a completed command with shell integration and output still available.'
          "
          @click="copyCommandOutput"
        >
          <span class="context-menu__icon" aria-hidden="true">⧉</span><span>Copy last command output</span>
        </button>
        <button
          v-if="hasCommandOutput && hasAgentTarget"
          type="button"
          class="context-menu__item"
          title="Review and edit the output before pasting it into a running agent tab."
          @click="reviewCommandOutput"
        >
          <span class="context-menu__icon" aria-hidden="true">↗</span><span>Review output for agent…</span>
        </button>
        <button
          type="button"
          class="context-menu__item"
          title="Export the last 500 lines of this terminal's scrollback to a text file via the system save dialog."
          @click="onSaveTranscript"
        >
          <span class="context-menu__icon">&#x21E9;</span><span>Save last 500 lines</span>
        </button>
        <button
          type="button"
          class="context-menu__item"
          title="Clear the terminal viewport (Ctrl+L equivalent). Scrollback is also wiped."
          @click="onClear"
        >
          <span class="context-menu__icon">&#x232B;</span><span>Clear output</span>
        </button>
        <template v-if="isSshPanel">
          <button
            type="button"
            class="context-menu__item"
            :title="
              tmuxTarget
                ? `Reconnect SSH and attach to ${tmuxTarget.name}${tmuxTarget.readOnly ? ' in read-only mode' : ''}.`
                : 'Re-establish the SSH connection — kills the current session if alive and starts a fresh one.'
            "
            @click="onRestart"
          >
            <span class="context-menu__icon">&#x21BB;</span
            ><span>{{ tmuxTarget ? "Reattach to tmux" : "Reconnect SSH" }}</span>
          </button>
          <button
            type="button"
            class="context-menu__item"
            data-testid="ssh-password-sign-in"
            title="Reconnect once with the account password instead of the SSH key or agent. Use it when the server accepts only a password, for example a Mac with FileVault right after a restart, which needs a password sign-in to unlock the disk before key sign-in works again. Asks for the password unless one is saved for the host. The host's sign-in settings do not change, so the next Reconnect SSH uses the key again."
            @click="onSshPasswordSignIn"
          >
            <span class="context-menu__icon">&#x1F511;</span><span>Reconnect with password</span>
          </button>
          <button
            type="button"
            class="context-menu__item context-menu__item--danger"
            :title="
              tmuxTarget
                ? 'Disconnect this SSH client and keep the tmux session running on the host.'
                : 'Close the SSH session immediately — the tab stays open, but the remote shell ends.'
            "
            @click="onDisconnectSsh"
          >
            <span class="context-menu__icon">&#x274C;</span
            ><span>{{ tmuxTarget ? "Detach from tmux" : "Disconnect SSH" }}</span>
          </button>
        </template>
        <button
          v-else
          type="button"
          class="context-menu__item"
          title="Kill the current process in this tab and re-run the tab's startup command. Useful when an agent gets stuck or you want a fresh session."
          @click="onRestart"
        >
          <span class="context-menu__icon">&#x21BB;</span><span>Restart</span>
        </button>
        <button
          v-if="canSignInIsolatedClaude"
          type="button"
          class="context-menu__item"
          data-testid="isolated-claude-sign-in"
          title="Run `claude auth login` in this tab's isolation, so the isolated Claude of this workspace gets a sign-in of its own. Use it when Claude stops at start because it is not signed in, or because your organization's managed settings could not be loaded. You sign in yourself in the browser; afterwards use Restart to start Claude again. The sign-in belongs to this workspace only."
          @click="onIsolatedClaudeSignIn"
        >
          <span class="context-menu__icon">&#x1F511;</span><span>Sign in to Claude</span>
        </button>
      </template>

      <template v-if="isSavedJiraView">
        <button
          type="button"
          class="context-menu__item"
          title="Change the name shown on this saved Jira tab."
          @click="onRenameJiraView"
        >
          <span class="context-menu__icon">&#x270E;</span><span>Rename view</span>
        </button>
        <button
          v-if="isSavedJiraBoardView"
          type="button"
          class="context-menu__item"
          title="Open this board as a workspace of its own, next to your Jira workspace."
          @click="onOpenJiraViewInOwnWorkspace"
        >
          <span class="context-menu__icon">&#x2197;</span><span>Open in own workspace</span>
        </button>
        <button
          v-if="jiraViewOrderIndex > 0"
          type="button"
          class="context-menu__item"
          title="Move this view one place earlier in the tab bar."
          @click="onMoveJiraView(-1)"
        >
          <span class="context-menu__icon">&#x2190;</span><span>Move left</span>
        </button>
        <button
          v-if="jiraViewOrderIndex >= 0 && jiraViewOrderIndex < jiraSavedViewIds.length - 1"
          type="button"
          class="context-menu__item"
          title="Move this view one place later in the tab bar."
          @click="onMoveJiraView(1)"
        >
          <span class="context-menu__icon">&#x2192;</span><span>Move right</span>
        </button>
      </template>

      <button
        v-if="hasPersistentPanel"
        type="button"
        class="context-menu__item"
        title="Open a scratchpad for this tab — free text for whatever you want to remember about it. Nothing acts on it; the note is saved with the workspace and marks the tab with a notes icon."
        @click="onNotes"
      >
        <span class="context-menu__icon">&#x1F4DD;</span><span>{{ hasNotes ? "Edit notes" : "Add notes" }}</span>
      </button>

      <button
        v-if="refreshKind"
        type="button"
        class="context-menu__item"
        :title="
          refreshKind === 'jira'
            ? 'Synchronize this Jira view in the background. Saved data stays visible.'
            : `Force a re-poll of ${refreshLabel} now (skip the configured poll interval) — refreshes container/PR data, comments, and statuses.`
        "
        @click="onRefresh"
      >
        <span class="context-menu__icon">&#x21BB;</span><span>Refresh {{ refreshLabel }}</span>
      </button>

      <button
        v-if="reviewDetachWorkspaceId"
        type="button"
        class="context-menu__item"
        title="Unlink this workspace from its pull request. The Review tab disappears and agent tabs stop getting the review MCP bridge and its Git tools. Git itself never needed this — a push will go to this checkout's own branch instead of the PR's source branch. The PR on the server is not touched."
        @click="onDetachReview"
      >
        <span class="context-menu__icon">&#x1F517;</span><span>Detach from PR review</span>
      </button>

      <button
        v-if="canAttachCompanion"
        type="button"
        class="context-menu__item"
        title="Attach a Reviewer/Planner/Consultant/Critic companion to this live conversation without restarting it — the companion evaluates the work already discussed here."
        @click="onAddCompanionAgent"
      >
        <span class="context-menu__icon">&#x1F916;</span><span>Add companion agent…</span>
      </button>

      <button
        v-if="handoffSessionId"
        type="button"
        class="context-menu__item"
        title="Hand the work of this tab over to another agent: a new tab, an open agent tab, or only files."
        @click="onHandOver"
      >
        <span class="context-menu__icon">&#x21C4;</span><span>Hand over to another agent…</span>
      </button>

      <template v-if="canClose">
        <div class="context-menu__divider"></div>
        <button
          type="button"
          class="context-menu__item context-menu__item--danger"
          title="Close this tab. Default panels (Git / Docker / Files / Browser) reopen on next workspace activation; closed PTY tabs do not."
          @click="onClose"
        >
          <span class="context-menu__icon">&#x2715;</span><span>Close tab</span>
        </button>
      </template>

      <template v-if="inGroup">
        <template v-if="moveTargets.length">
          <div class="context-menu__divider"></div>
          <div class="context-menu__label">Move to</div>
          <button
            v-for="target in moveTargets"
            :key="target.viewId"
            type="button"
            class="context-menu__item"
            :title="`Swap this tab with '${target.title}' so it occupies the slot in that direction.`"
            @click="onSwapWith(target.viewId)"
          >
            <span class="context-menu__icon">{{ target.arrow }}</span><span>{{ target.title }}</span>
          </button>
        </template>
        <div class="context-menu__divider"></div>
        <button
          type="button"
          class="context-menu__item"
          title="Remove just this tab from the split. Other tabs in the group stay split."
          @click="onRemoveFromGroup"
        >
          <span class="context-menu__icon">&#x2715;</span><span>Remove from split</span>
        </button>
        <button
          type="button"
          class="context-menu__item context-menu__item--danger"
          title="Disband the entire split layout — every tab in the group returns to a single full-width pane."
          @click="onDisbandGroup"
        >
          <span class="context-menu__icon">&#x2573;</span><span>Disband split</span>
        </button>
      </template>
      <template v-else-if="canAddToSplit">
        <div class="context-menu__divider"></div>
        <button
          type="button"
          class="context-menu__item"
          title="Add this tab to the existing split layout — fills the next free slot in the current layout."
          @click="onAddToGroup"
        >
          <span class="context-menu__icon">+</span><span>Add to split</span>
        </button>
      </template>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, type CSSProperties } from "vue";
import { Shield } from "@lucide/vue";
import { useAppStore } from "../../stores/app.js";
import { commandOutputTargets } from "../dialogs/command-output-targets.js";
import { useTerminalStore } from "../../stores/terminal.js";
import { useContextMenu } from "../../composables/useContextMenu.js";
import { LAYOUTS } from "../../app/layout-geometry.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { useSshStore } from "../../stores/ssh.js";
import { resolveSshLaunchVia } from "../../../electron/shared/ssh-connection.js";
import { handoffAgent } from "../../../electron/shared/agent-handoff.js";
import { parseAgentCommand } from "../../../electron/shared/agent-ssh.js";
import {
  isSandboxedPanel,
  type SandboxEligibilityPanel,
  type SandboxEligibilityWorkspace,
} from "../../../electron/shared/sandbox-eligibility.js";
import type { PanelLaunch, PanelState } from "../../../electron/shared/types/state.js";
import {
  isGitViewId,
  isDockerViewId,
  isReviewProviderViewId,
  isJiraViewId,
  isReviewViewId,
  isFilesViewId,
  isSftpViewId,
  isBrowserViewId,
  isTaskDashboardViewId,
  isAutomationDashboardViewId,
} from "../../app/helpers.js";
import {
  isProviderInboxKind,
  providerFromViewId,
  providerFromWorkspaceKind,
  REVIEW_PROVIDERS,
  reviewProviderInfo,
  type ReviewWorkspaceKind,
} from "../../../electron/shared/review-providers.js";
import { jiraViewIdFromTab } from "../../app/jira-view-tabs.js";
import { tabSessionId } from "../../app/selectors.js";

const store = useAppStore();
const sshStore = useSshStore();
const termStore = useTerminalStore();
const menuRef = ref<HTMLElement | null>(null);

const viewId = computed(() => store.contextMenu?.viewId || "");
const rawX = computed(() => store.contextMenu?.x || 0);
const rawY = computed(() => store.contextMenu?.y || 0);

const isTerminal = computed(() => {
  const id = viewId.value;
  if (!id) return false;
  return (
    !isGitViewId(id) &&
    !isDockerViewId(id) &&
    !isReviewProviderViewId(id) &&
    !isJiraViewId(id) &&
    !isReviewViewId(id) &&
    !isFilesViewId(id) &&
    !isSftpViewId(id) &&
    !isBrowserViewId(id) &&
    !isTaskDashboardViewId(id) &&
    !isAutomationDashboardViewId(id)
  );
});

const currentTab = computed(() => (store.workspaceTabs || []).find((t) => t.id === viewId.value) || null);

const jiraViewId = computed(() => jiraViewIdFromTab(viewId.value, store.myActiveWorkspaceId));
const jiraWorkspaceViews = computed(() => {
  const workspaceId = store.myActiveWorkspaceId;
  const state = store.payload?.jiraWorkspaceViews?.[workspaceId];
  return state?.profileId === (store.myActiveProfileId || "default") ? state : null;
});
const isSavedJiraView = computed(() => {
  const id = jiraViewId.value;
  return (
    store.activeWorkspace?.kind === "jira" &&
    !!id &&
    id !== "issues" &&
    !!jiraWorkspaceViews.value?.views.some((view) => view.viewId === id)
  );
});
const isSavedJiraBoardView = computed(() => {
  const id = jiraViewId.value;
  return (
    isSavedJiraView.value &&
    jiraWorkspaceViews.value?.views.some((view) => view.viewId === id && view.kind === "board" && view.boardId !== null)
  );
});
const jiraSavedViewIds = computed(
  () => jiraWorkspaceViews.value?.views.filter((view) => view.viewId !== "issues").map((view) => view.viewId) || [],
);
const jiraViewOrderIndex = computed(() => jiraSavedViewIds.value.indexOf(jiraViewId.value || ""));

const hasPersistentPanel = computed(() => {
  const target = store.getPanelByViewId(viewId.value);
  return Boolean(target);
});

const sshPanelLaunch = computed(() => {
  const target = store.getPanelByViewId(viewId.value) as { panel?: { launch?: PanelLaunch } } | undefined;
  const launch = target?.panel?.launch;
  return launch?.kind === "ssh" ? launch : undefined;
});
const isSshPanel = computed(() => Boolean(sshPanelLaunch.value));
// Desktop only: it gives the isolated Claude a sign-in of its own, and the remote route does not offer it. macOS only:
// on Linux and Windows (WSL) the isolated Claude shares the host's sign-in file, so a sign-in there would replace it.
const canSignInIsolatedClaude = computed(() => {
  if (store.getApi()?.isRemote || store.payload?.meta?.platform !== "darwin") return false;
  const target = store.getPanelByViewId(viewId.value) as
    { workspace?: SandboxEligibilityWorkspace; panel?: SandboxEligibilityPanel & { command?: string } } | undefined;
  return (
    isSandboxedPanel(target?.workspace, target?.panel) &&
    parseAgentCommand(target?.panel?.command)?.provider === "claude"
  );
});
const tmuxTarget = computed(() => sshPanelLaunch.value?.tmux);

// SFTP needs ssh2: System SSH and WSL tabs have no client of ours to open a file channel on.
const sftpUnsupportedReason = computed(() => {
  const launch = sshPanelLaunch.value;
  if (!launch) return "";
  const host = launch.sshInline ?? sshStore.hosts.find((candidate) => candidate.id === launch.sshHostId);
  if (!host) return "";
  const mode = resolveSshLaunchVia(
    (host as { advanced?: { launchVia?: string } }).advanced?.launchVia,
    store.payload?.appState?.settings?.ssh?.defaultLaunchVia,
  );
  return mode === "ssh2" ? "" : "File browsing needs Built-in SSH. This tab uses System SSH or WSL.";
});

const hasNotes = computed(() => {
  const target = store.getPanelByViewId(viewId.value) as { panel?: { notes?: string } } | undefined;
  return Boolean(target?.panel?.notes);
});

const canClose = computed(() => (currentTab.value ? currentTab.value.closable !== false : false));

const refreshKind = computed(() => {
  const id = viewId.value;
  if (isDockerViewId(id)) return "docker";
  const viewProvider = providerFromViewId(id);
  if (viewProvider) return REVIEW_PROVIDERS[viewProvider].workspaceKind;
  if (isJiraViewId(id)) return "jira";
  if (isReviewViewId(id)) {
    const wsId = id.replace(/^review:/, "");
    const ws = store.payload?.appState?.workspaces?.find((w) => w.id === wsId);
    // An unknown provider has nothing to refresh; never fall back to Azure.
    return reviewProviderInfo(ws?.review?.provider)?.workspaceKind || "";
  }
  return "";
});

// The Review tab has no panel to close — detaching the workspace from its PR
// is what removes it, and this menu is where users look for that (the sidebar
// workspace menu, the Git tab and the workspace editor also offer it).
const reviewDetachWorkspaceId = computed(() => {
  const id = viewId.value;
  if (!isReviewViewId(id)) return "";
  const workspaceId = id.replace(/^review:/, "");
  const ws = store.payload?.appState?.workspaces?.find((w) => w.id === workspaceId);
  return ws?.review?.prKey ? workspaceId : "";
});

const refreshLabel = computed(() => {
  const labels: Record<string, string> = {
    docker: "Docker",
    jira: "Jira",
  };
  const kind = refreshKind.value;
  const provider = providerFromWorkspaceKind(kind);
  return (provider && REVIEW_PROVIDERS[provider].label) || labels[kind] || "";
});

// "Add companion agent…" — only for a real, addressable terminal panel that
// isn't SSH and doesn't already belong to a task workspace (plan §3.1: "Akce
// se nezobrazuje u SSH, systémových panelů a uvnitř běžícího task workspace").
const currentWorkspaceKind = computed(() => {
  const target = store.getPanelByViewId(viewId.value) as { workspace?: { kind?: string } } | undefined;
  return target?.workspace?.kind || "";
});
const canAttachCompanion = computed(() => {
  if (!isTerminal.value || isSshPanel.value) return false;
  if (currentWorkspaceKind.value === "task") return false;
  return hasPersistentPanel.value;
});

// An ordinary local agent tab with a running process. The backend checks all of it again.
const handoffSessionId = computed(() => {
  const tab = currentTab.value;
  if (!store.contextMenu || !isTerminal.value || !tab?.processRunning) return "";
  if (typeof store.getApi()?.startAgentHandoff !== "function") return "";
  if (currentWorkspaceKind.value === "task" || currentWorkspaceKind.value === "automation") return "";
  const panel = (store.getPanelByViewId(viewId.value) as { panel?: PanelState } | undefined)?.panel;
  if (!panel || panel.launch || panel.hostedBy || panel.sandboxShell) return "";
  return handoffAgent(panel.command) ? tabSessionId(tab) || viewId.value : "";
});

function onHandOver() {
  const sessionId = handoffSessionId.value;
  store.hideContextMenu();
  store.openDialog("AgentHandoffDialog", { sourceSessionIds: [sessionId], onCancel: () => store.closeDialog() });
}

const inGroup = computed(() => Boolean(store.splitGroup?.viewIds.includes(viewId.value)));

// Slot extents per layout. Spanning panes (top pane of "top-split", left
// pane of "left-split") cover the full width/height, so their cMin/cMax
// or rMin/rMax reflect that — the arrow logic treats a target that spans
// past the source's center as "directly above/below/beside", not diagonal.
const SLOT_BOXES = {
  solo: [{ rMin: 0, rMax: 0, cMin: 0, cMax: 0 }],
  cols: [
    { rMin: 0, rMax: 0, cMin: 0, cMax: 0 },
    { rMin: 0, rMax: 0, cMin: 1, cMax: 1 },
  ],
  rows: [
    { rMin: 0, rMax: 0, cMin: 0, cMax: 0 },
    { rMin: 1, rMax: 1, cMin: 0, cMax: 0 },
  ],
  grid: [
    { rMin: 0, rMax: 0, cMin: 0, cMax: 0 },
    { rMin: 0, rMax: 0, cMin: 1, cMax: 1 },
    { rMin: 1, rMax: 1, cMin: 0, cMax: 0 },
    { rMin: 1, rMax: 1, cMin: 1, cMax: 1 },
  ],
  "top-split": [
    { rMin: 0, rMax: 0, cMin: 0, cMax: 1 },
    { rMin: 1, rMax: 1, cMin: 0, cMax: 0 },
    { rMin: 1, rMax: 1, cMin: 1, cMax: 1 },
  ],
  "left-split": [
    { rMin: 0, rMax: 1, cMin: 0, cMax: 0 },
    { rMin: 0, rMax: 0, cMin: 1, cMax: 1 },
    { rMin: 1, rMax: 1, cMin: 1, cMax: 1 },
  ],
};

interface SlotBox {
  rMin: number;
  rMax: number;
  cMin: number;
  cMax: number;
}

function boxCenter(box: SlotBox): { r: number; c: number } {
  return { r: (box.rMin + box.rMax) / 2, c: (box.cMin + box.cMax) / 2 };
}

function arrowFor(srcBox: SlotBox, tgtBox: SlotBox): string {
  const src = boxCenter(srcBox);
  let dr = 0;
  if (tgtBox.rMax < src.r) dr = -1;
  else if (tgtBox.rMin > src.r) dr = 1;
  let dc = 0;
  if (tgtBox.cMax < src.c) dc = -1;
  else if (tgtBox.cMin > src.c) dc = 1;
  if (dr < 0 && dc < 0) return "↖";
  if (dr < 0 && dc > 0) return "↗";
  if (dr > 0 && dc < 0) return "↙";
  if (dr > 0 && dc > 0) return "↘";
  if (dr < 0) return "↑";
  if (dr > 0) return "↓";
  if (dc < 0) return "←";
  if (dc > 0) return "→";
  return "⇄";
}

// List of swap targets for the currently right-clicked pane. Each entry
// has the target viewId, the arrow glyph showing which direction the pane
// will move into, and the target pane's title for context.
const moveTargets = computed(() => {
  // Rendered, not authoritative: slot indexes must line up with the panes that
  // are actually on screen (a dormant Companion Primary is in the persisted
  // group but occupies no slot).
  const sg = store.renderedSplitGroup;
  if (!sg || !inGroup.value) return [];
  const boxes = (
    SLOT_BOXES as Record<string, { rMin: number; rMax: number; cMin: number; cMax: number }[] | undefined>
  )[sg.layout];
  if (!Array.isArray(boxes)) return [];
  const srcIdx = sg.viewIds.indexOf(viewId.value);
  if (srcIdx < 0 || !boxes[srcIdx]) return [];
  const srcBox = boxes[srcIdx];
  const tabs = store.workspaceTabs || [];
  const out = [];
  for (let i = 0; i < sg.viewIds.length; i += 1) {
    if (i === srcIdx || !boxes[i]) continue;
    const tab = tabs.find((t) => t.id === sg.viewIds[i]);
    out.push({
      viewId: sg.viewIds[i],
      title: tab?.title || sg.viewIds[i],
      arrow: arrowFor(srcBox, boxes[i]),
    });
  }
  return out;
});

const canAddToSplit = computed(() => {
  if (inGroup.value || !store.splitGroup) return false;
  const slots = (LAYOUTS as Record<string, { slots: number } | undefined>)[store.splitGroup.layout]?.slots || 2;
  return store.splitGroup.viewIds.length < slots;
});

const adjustedX = ref(rawX.value);
const adjustedY = ref(rawY.value);

const menuStyle = computed((): CSSProperties => ({
  position: "fixed",
  left: `${adjustedX.value}px`,
  top: `${adjustedY.value}px`,
  zIndex: 9999,
}));

watch(
  () => store.contextMenu,
  async (menu) => {
    if (!menu) return;
    adjustedX.value = menu.x;
    adjustedY.value = menu.y;
    await nextTick();
    if (!menuRef.value) return;
    const rect = menuRef.value.getBoundingClientRect();
    if (rect.right > window.innerWidth) adjustedX.value = window.innerWidth - rect.width - 4;
    if (rect.bottom > window.innerHeight) adjustedY.value = window.innerHeight - rect.height - 4;
    if (isJiraViewId(menu.viewId) && store.contextMenu === menu) {
      menuRef.value.querySelector<HTMLElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    }
  },
  { immediate: true },
);

// Every handler MUST snapshot viewId.value before hideContextMenu() — the
// computed resolves against store.contextMenu, which hideContextMenu() sets
// to null, so any later read of viewId.value returns "".
function onFocus() {
  const id = viewId.value;
  store.hideContextMenu();
  store.activateView(id);
}

function onRestart() {
  const id = viewId.value;
  store.hideContextMenu();
  void useNotificationStore().runWithToast("Couldn't restart the terminal", () => store.restartSession(id));
}

function onEdit() {
  const id = viewId.value;
  store.hideContextMenu();
  store.editTabWithDialog(id);
}

function onRenameJiraView() {
  const id = viewId.value;
  const tab = currentTab.value;
  if (!id || !tab) return;
  const anchor = store.contextMenu?.anchor;
  store.hideContextMenu();
  store.openDialog("TextInputDialog", {
    eyebrow: "Jira",
    title: "Rename saved view",
    label: "View name",
    value: tab.title,
    submitLabel: "Save name",
    onCancel: () => {
      const focusWasInDialog =
        document.activeElement instanceof HTMLElement && !!document.activeElement.closest(".dialog");
      store.closeDialog();
      if (!focusWasInDialog) return;
      void nextTick(() => {
        if (document.activeElement !== document.body) return;
        const target =
          (anchor?.isConnected ? anchor : null) ||
          document.querySelector<HTMLElement>('[data-role="mobile-tab-picker-trigger"]');
        target?.focus({ preventScroll: true });
      });
    },
    onSubmit: async (title: string) => {
      await store.renameJiraWorkspaceView(id, title);
      store.closeDialog();
    },
  });
}

function onOpenJiraViewInOwnWorkspace() {
  const id = viewId.value;
  store.hideContextMenu();
  void store.openJiraViewInOwnWorkspace(id).catch((error: unknown) => {
    useNotificationStore().showError("Couldn't open the board in its own workspace", error);
  });
}

function onMoveJiraView(direction: -1 | 1) {
  const currentId = jiraViewId.value;
  const order = [...jiraSavedViewIds.value];
  const index = order.indexOf(currentId || "");
  const nextIndex = index + direction;
  if (index < 0 || nextIndex < 0 || nextIndex >= order.length) return;
  [order[index], order[nextIndex]] = [order[nextIndex], order[index]];
  const workspaceId = store.myActiveWorkspaceId;
  const profileId = store.myActiveProfileId || "default";
  store.hideContextMenu();
  void store.reorderJiraWorkspaceViews(order).catch((error: unknown) => {
    useNotificationStore().pushPersistentToast({
      title: "Couldn't reorder Jira views",
      body: error instanceof Error ? error.message : "The saved view order could not be changed.",
      kind: "error",
      profileId,
      workspaceId,
    });
  });
}

function onNotes() {
  const id = viewId.value;
  store.hideContextMenu();
  store.openTabNotesDialog(id);
}

async function onEditSshHost() {
  const id = viewId.value;
  store.hideContextMenu();
  await store.editSshHostForView(id);
}

function onBrowseFiles() {
  const target = store.getPanelByViewId(viewId.value) as { panel?: { id?: string } } | undefined;
  const panelId = target?.panel?.id;
  store.hideContextMenu();
  if (!panelId) return;
  void useNotificationStore().runWithToast("Couldn't open the file browser", () => store.openSftpTab(panelId));
}

function onIsolatedClaudeSignIn() {
  const id = viewId.value;
  store.hideContextMenu();
  store.restartSession(id, { agentSignIn: true }).catch((err) => {
    useNotificationStore().showError("Couldn't start the Claude sign-in", err);
  });
}

function onSshPasswordSignIn() {
  const id = viewId.value;
  store.hideContextMenu();
  store.restartSession(id, { sshPasswordSignIn: true }).catch((err) => {
    useNotificationStore().showError("Password sign-in failed", err);
  });
}

function onDisconnectSsh() {
  const id = viewId.value;
  store.hideContextMenu();
  // Guarantee visible feedback even when the backend no-ops (e.g. the session
  // already failed/exited). If the session IS live, session-manager will also
  // emit its own "Disconnected by user" banner — harmless duplicate.
  termStore.writeToTerminal?.(id, "\r\n\x1b[90m── Disconnect requested\x1b[0m\r\n");
  store
    .getApi()
    .closeTerminal?.(id)
    .catch((err) => {
      useNotificationStore().showError("Disconnect failed", err);
    });
}

function onSaveTranscript() {
  const id = viewId.value;
  // The stored name, not the displayed one: the agent's topic has no place in a file name.
  const stored = (store.getPanelByViewId(id) as { panel?: { title?: string } } | undefined)?.panel?.title;
  const title = stored || currentTab.value?.title || "";
  store.hideContextMenu();
  termStore.exportTerminalTranscript(id, { title });
}

function onFind() {
  const id = viewId.value;
  store.hideContextMenu();
  termStore.requestSearch(id);
}

const outputSessionId = computed(() => tabSessionId(currentTab.value) || viewId.value);
const hasCommandOutput = computed(
  () => !!store.contextMenu && !!termStore.readLastCommandOutput(outputSessionId.value),
);
const hasAgentTarget = computed(
  () => commandOutputTargets(store, outputSessionId.value, store.myActiveWorkspaceId || "").length > 0,
);

async function copyCommandOutput() {
  const text = termStore.readLastCommandOutput(outputSessionId.value);
  store.hideContextMenu();
  const notifications = useNotificationStore();
  try {
    if (!text) throw new Error("No completed command output is available.");
    if (!navigator.clipboard?.writeText) throw new Error("Clipboard access is unavailable.");
    await navigator.clipboard.writeText(text);
    notifications.pushEphemeralToast({ title: "Copied last command output", body: "", durationMs: 1800 });
  } catch (error) {
    notifications.showError("Could not copy command output", error);
  }
}
function showSshSecurity() {
  const sessionId = outputSessionId.value;
  store.hideContextMenu();
  store.openDialog("SshSecurityDialog", { sessionId });
}

function reviewCommandOutput() {
  const sessionId = outputSessionId.value;
  const workspaceId = store.myActiveWorkspaceId;
  store.hideContextMenu();
  if (!workspaceId || !termStore.readLastCommandOutput(sessionId)) {
    useNotificationStore().showError(
      "Output unavailable",
      "The command output changed. Try again after the command finishes.",
    );
    return;
  }
  store.openDialog("CommandOutputDialog", { sessionId, workspaceId, onCancel: () => store.closeDialog() });
}

function onSelectText() {
  const id = tabSessionId(currentTab.value) || viewId.value;
  store.hideContextMenu();
  if (!termStore.requestTextSelection(id)) {
    useNotificationStore().showError("Can't select text", "That terminal isn't available right now.");
  }
}

function onClear() {
  const id = viewId.value;
  store.hideContextMenu();
  termStore.clearTerminalViewport(id);
}

function onClose() {
  const id = viewId.value;
  store.hideContextMenu();
  store.closeTab(id);
}

async function onRefresh() {
  const kind = refreshKind.value;
  const id = viewId.value;
  store.hideContextMenu();
  if (kind === "docker") store.refreshDocker();
  else if (isProviderInboxKind(kind)) {
    const refreshByKind: Record<ReviewWorkspaceKind, () => Promise<unknown>> = {
      azure: store.refreshAzure,
      github: store.refreshGitHub,
      gitlab: store.refreshGitLab,
      gitea: store.refreshGitea,
    };
    const refresh = refreshByKind[kind];
    await useNotificationStore().runWithToast("Refresh failed", () => refresh());
  } else if (kind === "jira") {
    const workspaceId = store.myActiveWorkspaceId;
    const jiraViewId = jiraViewIdFromTab(id, workspaceId);
    const api = store.getApi();
    if (!jiraViewId || !api?.refreshJiraWorkspaceViews) return;
    void api
      .refreshJiraWorkspaceViews({ workspaceId, ...(jiraViewId === "issues" ? {} : { viewId: jiraViewId }) })
      .catch((error: unknown) => {
        useNotificationStore().pushPersistentToast({
          title: "Couldn't refresh Jira view",
          body: error instanceof Error ? error.message : "Jira synchronization could not start.",
          kind: "error",
          profileId: store.myActiveProfileId || "default",
        });
      });
  }
}

function onDetachReview() {
  const workspaceId = reviewDetachWorkspaceId.value;
  store.hideContextMenu();
  void store.confirmAndDetachWorkspaceReview(workspaceId);
}

function onRemoveFromGroup() {
  const id = viewId.value;
  store.hideContextMenu();
  store.ctxRemoveFromGroup(id);
}

function onSwapWith(targetId: string): void {
  const id = viewId.value;
  store.hideContextMenu();
  store.swapInSplit(id, targetId);
}

function onDisbandGroup() {
  store.hideContextMenu();
  store.disbandSplit();
}

function onAddToGroup() {
  store.ctxAddToGroup(viewId.value);
  store.hideContextMenu();
}

function onAddCompanionAgent() {
  const id = viewId.value;
  store.hideContextMenu();
  store.openCompanionAgentDialog(id);
}

useContextMenu({
  isOpen: () => !!store.contextMenu,
  menuRef,
  onClose: () => {
    const menu = store.contextMenu;
    const activeElement = document.activeElement;
    store.hideContextMenu();
    if (!menu?.anchor || !isJiraViewId(menu.viewId)) return;
    // Escape/outside dismissal restores keyboard navigation. Do not steal
    // focus from a clicked control elsewhere or from an action that opened a dialog.
    if (activeElement !== document.body && !menuRef.value?.contains(activeElement)) return;
    void nextTick(() => {
      if (store.contextMenu) return;
      const target =
        (menu.anchor?.isConnected ? menu.anchor : null) ||
        document.querySelector<HTMLElement>('[data-role="mobile-tab-picker-trigger"]');
      target?.focus({ preventScroll: true });
    });
  },
});
</script>
