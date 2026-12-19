<template>
  <div ref="root" class="fc" tabindex="-1" @keydown="onKeydown" @paste="onPaste" @mousedown="onRootMouseDown">
    <nav v-if="narrow" class="fc__switch" aria-label="Commander panels">
      <button
        type="button"
        :aria-pressed="!narrowShowsView && activeIndex === 0"
        :class="{ 'fc__switch--active': !narrowShowsView && activeIndex === 0 }"
        title="Activate the left panel. Tab switches sides."
        @click="showPanel(0)"
      >
        Left
      </button>
      <button
        type="button"
        :aria-pressed="!narrowShowsView && activeIndex === 1"
        :class="{ 'fc__switch--active': !narrowShowsView && activeIndex === 1 }"
        title="Activate the right panel. Tab switches sides."
        @click="showPanel(1)"
      >
        Right
      </button>
      <button
        v-if="quickViewOpen || editorOpen || compareOpen || terminalShown"
        type="button"
        :aria-pressed="narrowShowsView"
        :class="{ 'fc__switch--active': narrowShowsView }"
        title="Return to the open preview, editor, comparison or terminal."
        @click="narrowShowsView = true"
      >
        {{ editorOpen ? "Edit" : compareOpen ? "Compare" : quickViewOpen ? "View" : "Terminal" }}
      </button>
    </nav>
    <div class="fc__main">
      <Splitpanes v-if="!narrow" class="default-theme fm-splitpanes">
        <Pane v-for="index in sides" :key="index" :size="50" :min-size="15">
          <FileCommanderEditor
            v-if="editorOpen && activeIndex !== index"
            :can-pop-out="canPopOut"
            @close="closeEditorAndFocus"
            @pop-out="popOutEditor"
          />
          <FileCommanderQuickView
            v-else-if="quickViewOpen && activeIndex !== index"
            :view="quickView"
            @close="closeQuickView"
          />
          <FileCommanderCompare
            v-else-if="compareOpen && activeIndex !== index"
            :view="compareView"
            @close="closeCompare"
          />
          <FileCommanderTerminal
            v-else-if="terminalShown && activeIndex !== index"
            v-bind="terminalProps"
            @select="selectHosted"
            @close="closeHostedTerminal"
            @move-to-tab="moveHostedToTab"
            @focusin="onTerminalFocusIn"
          />
          <FileCommanderPanel
            v-else
            :ref="(el) => setPanelRef(index, el)"
            v-bind="panelProps(index)"
            v-on="panelListeners(index)"
          />
        </Pane>
      </Splitpanes>
      <div v-else class="fc__single">
        <FileCommanderEditor
          v-if="editorOpen && narrowShowsView"
          :can-pop-out="canPopOut"
          @close="closeEditorAndFocus"
          @pop-out="popOutEditor"
        />
        <FileCommanderQuickView
          v-else-if="quickViewOpen && narrowShowsView"
          :view="quickView"
          @close="closeQuickView"
        />
        <FileCommanderCompare v-else-if="compareOpen && narrowShowsView" :view="compareView" @close="closeCompare" />
        <FileCommanderTerminal
          v-else-if="terminalShown && narrowShowsView"
          v-bind="terminalProps"
          @select="selectHosted"
          @close="closeHostedTerminal"
          @move-to-tab="moveHostedToTab"
          @focusin="onTerminalFocusIn"
        />
        <FileCommanderPanel
          v-else
          :ref="(el) => setPanelRef(activeIndex, el)"
          v-bind="panelProps(activeIndex)"
          v-on="panelListeners(activeIndex)"
        />
      </div>
    </div>
    <CommanderImageDialog
      v-if="annotation"
      :entry="annotation.entry"
      :root-path="annotation.rootPath"
      @close="closeAnnotation"
    />
    <CommanderRemoteEditor
      v-if="remoteEditor"
      v-bind="remoteEditor"
      @close="closeRemoteEditor"
      @saved="refreshRemote"
    />
    <SftpTransfersStrip
      v-if="sftp.runs.value.length"
      :runs="sftp.runs.value"
      :speeds="sftp.speeds.value"
      @cancel="sftp.cancel"
      @dismiss="sftp.dismiss"
    />
    <FileCommanderConflicts ref="conflicts" />
    <FileCommanderProgress v-if="!narrowTerminalOnly && store.transfer?.scope === scope" />
    <div v-if="!narrowTerminalOnly" class="fc__selection">
      <button
        type="button"
        :aria-pressed="selecting"
        :title="
          'Space or Insert marks one item, Shift+arrows extends the selection, + and - match names, and * inverts marks.' +
          (macKeyboard ? ' Cmd+C copies the selection. Cmd+V pastes, Cmd+Option+V moves.' : '')
        "
        @click="selecting = !selecting"
      >
        {{ selecting ? "Done" : "Select" }}
      </button>
      <template v-if="source.marked.size">
        <span role="status"
          >{{ source.marked.size }} selected<span v-if="hiddenMarks"> · {{ hiddenMarks }} hidden</span></span
        >
        <button
          type="button"
          aria-label="Clear selection"
          :title="`Clear all marks in this panel, including hidden items (${fileShortcut('Shift+A')})`"
          @click="source.marked.clear()"
        >
          Clear
        </button>
      </template>
      <span v-else class="fc__current">{{ cursorEntry?.name }}</span>
      <span
        v-if="copied"
        role="status"
        class="fc__current"
        title="Cmd+V copies here. Cmd+Option+V moves here. Escape clears this selection."
        >{{ copied.entries.length }} copied · Cmd+V / ⌥⌘V</span
      >
      <button
        type="button"
        class="fc__destination"
        :title="'Switch to the other panel (Tab) · ' + locationLabel(other.path, other.remote)"
        @click="showPanel(activeIndex === 0 ? 1 : 0)"
      >
        →
        {{
          source.path === other.path && source.remote?.panelId === other.remote?.panelId
            ? "Choose folder"
            : locationLabel(other.path, other.remote)
        }}
      </button>
    </div>
    <div v-if="!narrowTerminalOnly" class="fc__fkeys">
      <button
        type="button"
        class="fc__fkey"
        title="Rename (F2 or Shift+F6)"
        :disabled="!cursorEntry"
        @click="renameCursor"
      >
        <span class="fc__fkey-num">F2</span><span class="fc__fkey-label">Rename</span>
      </button>
      <button
        type="button"
        class="fc__fkey"
        :aria-pressed="quickViewOpen"
        :title="`Quick View (${quickViewKeys}). Use ↑ and ↓ to browse, then Escape to close.`"
        @click="toggleQuickView"
      >
        <span class="fc__fkey-num">F3</span><span class="fc__fkey-label">View</span>
        <span v-if="macKeyboard" class="fc__alternative" aria-hidden="true">⌘Y</span>
      </button>
      <button
        type="button"
        class="fc__fkey"
        :title="
          remoteActive
            ? `Edit a remote UTF-8 text file up to 1 MiB (${editKeys}). Shift+F4 creates a new file.`
            : `Edit text or annotate an image (${editKeys}). Shift+F4 creates a new file.`
        "
        :aria-pressed="editorOpen"
        :disabled="!editorOpen && cursorEntry?.kind !== 'file'"
        @click="toggleEditor"
      >
        <span class="fc__fkey-num">F4</span><span class="fc__fkey-label">Edit</span>
        <span v-if="macKeyboard" class="fc__alternative" aria-hidden="true">⇧⌘E</span>
      </button>
      <button
        type="button"
        class="fc__fkey"
        :title="
          transferProblem ||
          `Copy ${selectionLabel} to ${locationLabel(other.path, other.remote)} (F5). Review the destination before copying.`
        "
        :disabled="!transferable"
        @click="transferSelected('copy')"
      >
        <span class="fc__fkey-num">F5</span><span class="fc__fkey-label">Copy</span>
      </button>
      <button
        type="button"
        class="fc__fkey"
        :title="
          moveProblem ||
          `Move ${selectionLabel} to ${locationLabel(other.path, other.remote)} (F6). Matching names are skipped.`
        "
        :disabled="!transferable || !!moveProblem"
        @click="transferSelected('move')"
      >
        <span class="fc__fkey-num">F6</span><span class="fc__fkey-label">Move</span>
      </button>
      <button
        type="button"
        class="fc__fkey"
        :title="`Create a folder in ${locationLabel(source.path, source.remote)} (${newFolderKeys})`"
        :disabled="!store.rootPath || !!source.error"
        @click="createFolder"
      >
        <span class="fc__fkey-num">F7</span>
        <span class="fc__fkey-label fc__fkey-label--long">New folder</span>
        <span class="fc__fkey-label fc__fkey-label--short">MkDir</span>
        <span v-if="macKeyboard" class="fc__alternative" aria-hidden="true">⇧⌘N</span>
      </button>
      <button
        type="button"
        class="fc__fkey"
        :disabled="!deleteTarget"
        :title="
          deleteProblem ||
          (deleteTarget
            ? `Permanently delete ${deleteTarget.relativePath} after confirmation (F8 or Delete)`
            : 'Choose one item to delete (F8)')
        "
        @click="deleteCursor"
      >
        <span class="fc__fkey-num">F8</span><span class="fc__fkey-label">Delete</span>
      </button>
    </div>
    <dialog
      ref="markMaskDialog"
      class="fc__mark-dialog"
      :aria-label="markMaskAction === 'select' ? 'Select by mask' : 'Deselect by mask'"
      @cancel.prevent="closeMarkMask"
      @keydown.stop
      @mousedown.stop
    >
      <form @submit.prevent="applyMarkMask">
        <h3>{{ markMaskAction === "select" ? "Select by mask" : "Deselect by mask" }}</h3>
        <label>
          Filename mask
          <input
            ref="markMaskInput"
            v-model="markMask"
            title="Match visible names. Use *.jpg for JPEG files or ? for one character."
            required
            placeholder="*.txt"
          />
        </label>
        <p>Use * for any number of characters and ? for one character.</p>
        <footer>
          <button
            type="button"
            class="button button--ghost"
            title="Keep the current selection (Esc)"
            @click="closeMarkMask"
          >
            Cancel
          </button>
          <button
            type="submit"
            class="button"
            :disabled="!markMask"
            title="Apply the mask to visible entries in this panel (Enter)"
          >
            {{ markMaskAction === "select" ? "Select" : "Deselect" }}
          </button>
        </footer>
      </form>
    </dialog>
    <dialog
      ref="worktreeDialog"
      class="fc__mark-dialog"
      aria-label="Compare with worktree"
      @cancel.prevent="closeWorktreeChooser"
      @keydown.stop
      @mousedown.stop
    >
      <form @submit.prevent="compareWorktree">
        <h3>Compare with worktree</h3>
        <p>{{ worktreeSource?.relativePath }}</p>
        <label>
          Worktree
          <CustomSelect
            v-model="worktreeTargetPath"
            aria-label="Worktree"
            placeholder="Choose a worktree"
            :options="
              worktreeTargets.map((target) => ({ value: target.path, label: target.label + ' (' + target.path + ')' }))
            "
          />
        </label>
        <footer>
          <button type="button" class="button button--ghost" @click="closeWorktreeChooser">Cancel</button>
          <button type="submit" class="button" :disabled="!worktreeTargetPath">Compare</button>
        </footer>
      </form>
    </dialog>
  </div>
</template>

<script setup lang="ts">
import CustomSelect from "../../common/CustomSelect.vue";
import {
  useCommanderSftp,
  remotePath,
  remoteRelative,
  target as sshTarget,
  type RemoteSource,
} from "./commander-sftp.js";
import SftpTransfersStrip from "../sftp/SftpTransfersStrip.vue";
import { macKeyboard, fileShortcut, quickViewKeys, editKeys, newFolderKeys, isNewFolderKey } from "./file-shortcuts.js";
import { computed, defineAsyncComponent, inject, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { Splitpanes, Pane } from "splitpanes";
import { useFileManagerStore } from "../../../stores/file-manager.js";
import { useAppStore } from "../../../stores/app.js";
import { useTerminalStore } from "../../../stores/terminal.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import { findHostedPanels } from "../../../app/selectors.js";
import { filesOwnerWorkspaceIdKey } from "../../../types/keys.js";
import { agentTemplatesForPlatform, shellTemplatesForPlatform, type TabTemplate } from "../../../app/tab-templates.js";
import type { GitSnapshot, WorkspaceState } from "../../../../electron/shared/types/state.js";
import { rlog } from "../../../lib/renderer-log.js";
import FileCommanderConflicts from "./FileCommanderConflicts.vue";
import FileCommanderProgress from "./FileCommanderProgress.vue";
import FileCommanderPanel from "./FileCommanderPanel.vue";
import FileCommanderQuickView from "./FileCommanderQuickView.vue";
import FileCommanderEditor from "./FileCommanderEditor.vue";
import FileCommanderCompare from "./FileCommanderCompare.vue";
import FileCommanderTerminal from "./FileCommanderTerminal.vue";
import { guessLanguageFromPath } from "./language-map.js";
import { isPeerWindow } from "../../../window-backend.js";
import { isTextEntryTarget } from "../../../lib/text-entry.js";
import {
  buildRows,
  commanderMarksFor,
  commanderRootMemory as rootMemory,
  HISTORY_LIMIT,
  isAbsolutePathText,
  parentPath,
  recallCommanderSort,
  recallHostedSelection,
  rememberCommanderRoot,
  rememberCommanderSorts,
  rememberHostedSelection,
  rootRelativePath,
  searchRowIndex,
  type CommanderEntry,
  type CommanderRow,
  type CommanderSortKey,
  type CompareViewState,
  type QuickViewState,
} from "./commander-helpers.js";

interface PanelState {
  remote?: RemoteSource;
  path: string;
  filter: string;
  anchor: string | null;
  truncated: boolean;
  entries: CommanderEntry[];
  cursor: number;
  marked: Set<string>;
  sortBy: CommanderSortKey;
  sortAsc: boolean;
  loading: boolean;
  error: string;
  loadToken: number;
  history: string[];
  historyIndex: number;
}

const CommanderRemoteEditor = defineAsyncComponent(() => import("./CommanderRemoteEditor.vue"));
const remoteEditor = ref<{ host: RemoteSource; path: string; create?: boolean } | null>(null);
function closeRemoteEditor() {
  remoteEditor.value = null;
  focus();
}
const CommanderImageDialog = defineAsyncComponent(() => import("./CommanderImageDialog.vue"));
const annotation = ref<{ entry: CommanderEntry; rootPath: string } | null>(null);
function closeAnnotation() {
  annotation.value = null;
  focus();
}
const QUICK_VIEW_MAX_CHARS = 200_000;
const QUICK_VIEW_DELAY_MS = 150;
const SEARCH_TIMEOUT_MS = 1500;
const sides = [0, 1];

const AGENT_STORAGE_KEY = "strideterm-commander-agent";
const SHELL_STORAGE_KEY = "strideterm-commander-shell";

const props = defineProps<{ narrow?: boolean; hostViewId?: string }>();

const store = useFileManagerStore();
const appStore = useAppStore();
const termStore = useTerminalStore();
const folderMenu = inject<((event: MouseEvent, path: string) => void) | null>("fm-folder-menu", null);
const fmContextMenu = inject<((event: MouseEvent, entry: CommanderEntry) => void) | null>("fm-context-menu", null);
const fmRename = inject<((entry: CommanderEntry) => void) | null>("fm-rename", null);
const fmDelete = inject<((entry: CommanderEntry) => void) | null>("fm-delete", null);
const fmCreateFile = inject<((_path: string) => void) | null>("fm-create-file", null);
const fmCreateDir = inject<((_path: string) => void) | null>("fm-create-dir", null);

const root = ref<HTMLElement | null>(null);
const conflicts = ref<InstanceType<typeof FileCommanderConflicts> | null>(null);

function newPanel(side: number, path = ""): PanelState {
  return {
    path,
    filter: "",
    anchor: null,
    truncated: false,
    entries: [],
    cursor: 0,
    marked: new Set(),
    ...recallCommanderSort(side),
    loading: false,
    error: "",
    loadToken: 0,
    history: [path],
    historyIndex: 0,
  };
}

const panels = ref<PanelState[]>([newPanel(0), newPanel(1)]);
const activeIndex = ref<0 | 1>(0);
function refreshRemote() {
  recentImages.clear();
  for (const panel of panels.value) if (panel.remote) void load(panel);
}
const sftp = useCommanderSftp(() => {
  for (const panel of panels.value) void load(panel);
}, focus);
function remoteCreateFile() {
  const panel = source.value;
  if (panel.remote && !panel.error && !panel.loading)
    remoteEditor.value = { host: panel.remote, path: remotePath(panel.path), create: true };
}
function remoteUpload() {
  const panel = source.value;
  if (panel.remote && !panel.error && !panel.loading) void sftp.upload(panel.remote, panel.path);
}
const remoteActive = computed(() => !!panels.value[activeIndex.value]?.remote);
let retainedRemote: { root: string; index: number; panel: PanelState } | null = null;
async function switchSource(index: number, remote?: RemoteSource, path?: string) {
  if (
    !ownerIsActive.value ||
    (remote &&
      (ownerWorkspace.value?.sandboxEnabled ||
        appStore.isRemoteTransport ||
        isPeerWindow() ||
        remote.workspaceId !== ownerWorkspace.value?.id))
  )
    return;
  if (editorOpen.value && !(await closeEditor())) return;
  closeCompare();
  closeQuickView();
  hideTerminal();
  endSearch();
  setActive(index as 0 | 1);
  const old = panels.value[index];
  old.loadToken++;
  const start = path ?? (remote ? "" : workspacePath.value);
  panels.value[index] = { ...newPanel(index, start), remote };
  const panel = panels.value[index];
  panel.loading = true;
  focus();
  try {
    if (remote && path === undefined) {
      const initial = await sftp.initialPath(remote);
      if (panels.value[index] !== panel || panel.loadToken) return;
      panel.path = initial;
      panel.history = [initial];
    }
    await load(panel, null);
    remember();
  } catch (error) {
    panel.loading = false;
    panel.error = error instanceof Error ? error.message : String(error);
  }
}
async function chooseDrive(index: number) {
  if (atDrive.value && panels.value[index].remote) return switchSource(index, undefined, "");
  await openParent(index, true);
}

const selecting = ref(false);
const narrowShowsView = ref(false);
const quickViewOpen = ref(false);
const quickView = ref<QuickViewState>({ status: "none", name: "" });
const compareOpen = ref(false);
const compareView = ref<CompareViewState>({ status: "loading", title: "" });
let compareToken = 0;
const worktreeDialog = ref<HTMLDialogElement | null>(null);
const worktreeSource = ref<ComparisonFile | null>(null);
const worktreeTargetPath = ref("");
const searchText = ref("");
let searchTimer: ReturnType<typeof setTimeout> | null = null;
const editorOpen = ref(false);
let editorCreatedTab: string | null = null;
type PanelControls = Pick<InstanceType<typeof FileCommanderPanel>, "pageSize" | "startPathEdit" | "openSources">;
const panelRefs: (PanelControls | null)[] = [null, null];
const terminalOpen = ref(true);
const terminalWantsFocus = ref(false);
const lastAgentKey = ref(readStored(AGENT_STORAGE_KEY));
const lastShellKey = ref(readStored(SHELL_STORAGE_KEY));

function readStored(key: string): string {
  try {
    return localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}

function writeStored(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // remembering the choice is a convenience
  }
}

const injectedOwnerId = inject(filesOwnerWorkspaceIdKey, null);
const ownerWorkspace = computed<WorkspaceState | null>(() => {
  const ownerId = injectedOwnerId?.value;
  if (ownerId) {
    const workspaces = (appStore.payload?.appState?.workspaces ?? []) as WorkspaceState[];
    return workspaces.find((candidate) => candidate.id === ownerId) ?? null;
  }
  const container = appStore.payload?.workspace as unknown as {
    workspace?: WorkspaceState;
    project?: WorkspaceState;
  } | null;
  return container?.workspace ?? container?.project ?? null;
});
const ownerIsActive = computed(() => !injectedOwnerId?.value || injectedOwnerId.value === appStore.myActiveWorkspaceId);
const worktreeTargets = computed(() => {
  const workspace = ownerWorkspace.value;
  if (!workspace?.cwd) return [];
  const normalize = (path: string) => {
    const key = path.replace(/\\/g, "/").replace(/\/+$/, "");
    return platform.value === "win32" ? key.toLowerCase() : key;
  };
  const snapshot = appStore.getGitSnapshot(workspace.id, workspace.cwd) as GitSnapshot | null;
  if (snapshot?.worktreePath && normalize(snapshot.worktreePath) !== normalize(workspace.cwd)) return [];
  const workspaces = new Map(
    (appStore.filteredWorkspaces as WorkspaceState[])
      .filter((candidate) => candidate.cwd && (candidate.profileId || "default") === (workspace.profileId || "default"))
      .map((candidate) => [normalize(candidate.cwd), candidate]),
  );
  return (snapshot?.siblingWorktrees ?? []).flatMap((worktree) => {
    const target = workspaces.get(normalize(worktree.path));
    if (!target || worktree.isCurrent || worktree.bare || normalize(worktree.path) === normalize(workspace.cwd))
      return [];
    return [{ path: target.cwd, label: worktree.branch || target.name || target.cwd }];
  });
});
const hostedPanels = computed(() => {
  const workspace = ownerWorkspace.value;
  return workspace && props.hostViewId ? findHostedPanels(workspace.panels, props.hostViewId) : [];
});
const selectedHostedId = ref(props.hostViewId ? recallHostedSelection(props.hostViewId) : "");
const hostedPanel = computed(() => {
  const workspace = ownerWorkspace.value;
  const list = hostedPanels.value;
  const panel = list.find((p) => p.id === selectedHostedId.value) ?? list[list.length - 1];
  return workspace && panel ? { workspaceId: workspace.id, panel } : null;
});

function selectHostedPanel(panelId: string) {
  selectedHostedId.value = panelId;
  if (props.hostViewId) rememberHostedSelection(props.hostViewId, panelId);
}

watch(hostedPanels, (list, previous) => {
  if (!list.length || list.some((p) => p.id === selectedHostedId.value)) return;
  const index = previous.findIndex((p) => p.id === selectedHostedId.value);
  selectHostedPanel(list[Math.min(Math.max(index, 0), list.length - 1)].id);
});
const terminalShown = computed(() => !!hostedPanel.value && terminalOpen.value);
const narrowTerminalOnly = computed(
  () =>
    props.narrow &&
    narrowShowsView.value &&
    terminalShown.value &&
    !editorOpen.value &&
    !quickViewOpen.value &&
    !compareOpen.value,
);
const terminalSessionId = computed(() =>
  hostedPanel.value ? `${hostedPanel.value.workspaceId}:${hostedPanel.value.panel.id}` : "",
);
const terminalProps = computed(() => ({
  sessionId: terminalSessionId.value,
  selectedId: hostedPanel.value?.panel.id ?? "",
  tabs: hostedPanels.value.map((p) => ({ id: p.id, title: p.title || "Terminal", cwd: p.cwd || "" })),
}));

function launchItems(templates: TabTemplate[]) {
  return templates.map((tmpl) => {
    const name = tmpl.title || tmpl.command || "Shell";
    return { key: name, icon: tmpl.icon || "", label: name, command: tmpl.command || "" };
  });
}

const platform = computed(() => appStore.payload?.meta?.platform || "");
const agents = computed(() =>
  launchItems(agentTemplatesForPlatform(appStore.payload?.appState?.tabTemplates, platform.value)),
);
const shells = computed(() =>
  launchItems(shellTemplatesForPlatform(appStore.payload?.appState?.tabTemplates, platform.value)),
);

const atDrive = computed(() => /^(?:[a-z]:)?[\\/]$/i.test(store.rootPath));
const rootName = computed(() => store.rootPath.split(/[\\/]/).filter(Boolean).pop() || "/");

function rowsOf(panel: PanelState): CommanderRow[] {
  return buildRows(panel.entries, {
    path: panel.path,
    showHidden: store.showHidden,
    filter: panel.filter,
    sortBy: panel.sortBy,
    sortAsc: panel.sortAsc,
  });
}

const rowsByPanel = computed(() => panels.value.map(rowsOf));

function cursorOf(index: number): number {
  const rows = rowsByPanel.value[index] || [];
  return Math.min(Math.max(panels.value[index]?.cursor ?? 0, 0), Math.max(rows.length - 1, 0));
}

const cursorRow = computed<CommanderRow | null>(
  () => rowsByPanel.value[activeIndex.value]?.[cursorOf(activeIndex.value)] ?? null,
);
const cursorEntry = computed(() => cursorRow.value?.entry ?? null);

function remember(rootPath = store.rootPath) {
  if (!rootPath) return;
  const cursorKey = (index: number) => rowsByPanel.value[index]?.[cursorOf(index)]?.key ?? null;
  rememberCommanderRoot(rootPath, {
    paths: [panels.value[0].remote ? "" : panels.value[0].path, panels.value[1].remote ? "" : panels.value[1].path],
    cursors: [panels.value[0].remote ? null : cursorKey(0), panels.value[1].remote ? null : cursorKey(1)],
    active: activeIndex.value,
  });
}

async function load(panel: PanelState, focus?: string | null, fallbackToRoot = false) {
  const token = ++panel.loadToken;
  const requestRoot = store.rootPath;
  const keepKey = focus === undefined ? rowsOf(panel)[panel.cursor]?.key : null;
  panel.loading = true;
  panel.error = "";
  try {
    const result = panel.remote ? await sftp.list(panel.remote, panel.path) : await store.listDirectory(panel.path);
    if (token !== panel.loadToken || requestRoot !== store.rootPath) return;
    panel.entries = result.entries as CommanderEntry[];
    panel.truncated = result.truncated;
    const rows = rowsOf(panel);
    const wanted = focus ?? keepKey;
    const found = wanted ? rows.findIndex((row) => row.key === wanted) : -1;
    if (found >= 0) panel.cursor = found;
    else if (focus !== undefined) panel.cursor = 0;
    if (!result.truncated) {
      const keys = new Set(panel.entries.map((entry) => entry.relativePath));
      for (const key of panel.marked) if (!keys.has(key)) panel.marked.delete(key);
    }
  } catch (err) {
    if (token !== panel.loadToken || requestRoot !== store.rootPath) return;
    if (fallbackToRoot && panel.path) {
      rlog("info", "file-commander: restored folder is gone, using the root", { path: panel.path });
      panel.path = "";
      panel.history = [""];
      panel.historyIndex = 0;
      panel.marked = commanderMarksFor(requestRoot, panels.value.indexOf(panel), "", true);
      panel.loading = false;
      remember();
      return load(panel, null);
    }
    panel.entries = [];
    panel.error = (err as Error)?.message || "Failed to list directory";
    rlog("warn", "file-commander: listing failed", { path: panel.path, err: panel.error });
  } finally {
    if (token === panel.loadToken) panel.loading = false;
  }
}

function go(index: number, path: string, focus: string | null = null, record = true) {
  const panel = panels.value[index];
  endSearch();
  if (record && path !== panel.path) {
    panel.history = [...panel.history.slice(0, panel.historyIndex + 1), path].slice(-HISTORY_LIMIT);
    panel.historyIndex = panel.history.length - 1;
  }
  panel.path = path;
  panel.filter = "";
  panel.anchor = null;
  panel.truncated = false;
  selecting.value = false;
  // Keys pressed before the new listing arrives must not act on the previous folder's entries (F8 would delete one).
  panel.entries = [];
  panel.marked = panel.remote ? new Set() : commanderMarksFor(store.rootPath, index, path, true);
  panel.cursor = 0;
  remember();
  return load(panel, focus);
}

function pathFailed(title: string, body: string) {
  useNotificationStore().pushEphemeralToast({ title, body, kind: "error", durationMs: 6000 });
}

async function openTypedPath(index: number, text: string): Promise<void> {
  const panel = panels.value[index];
  if (panel.remote) return go(index, remoteRelative(text.startsWith("/") ? text : panel.path + "/" + text));
  if (allowParent.value && /^[\\/]$/.test(text.trim())) {
    await openParent(index, true);
    return;
  }
  const relative = rootRelativePath(store.rootPath, text, platform.value);
  if (relative === null) {
    pathFailed("Path is outside this workspace", `${text.trim()} is not under ${store.rootPath}.`);
    return;
  }
  if (!relative) {
    await go(index, "");
    return;
  }
  const parent = parentPath(relative);
  const same = (a: string, b: string) => (platform.value === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  try {
    const { entries, truncated } = await store.listDirectory(parent);
    const target = (entries as CommanderEntry[]).find((entry) => same(entry.relativePath, relative));
    if (!target && truncated) {
      pathFailed("Partial folder listing", "This path was not found in the visible part of the folder.");
      return;
    }
    if (!target) {
      pathFailed("Path not found", `${text.trim()} does not exist.`);
      return;
    }
    if (target.kind === "directory") await go(index, target.relativePath);
    else await go(index, parentPath(target.relativePath), target.relativePath);
  } catch (err) {
    pathFailed("Cannot open the path", (err as Error)?.message || String(err));
  }
}

function onPaste(event: ClipboardEvent) {
  const target = event.target as HTMLElement | null;
  if (target?.closest?.("input, textarea, [contenteditable='true'], .monaco-editor, .fce__body, .fct")) return;
  // Only an absolute path is taken: other clipboard text (a token, a password) must never reach a toast or the log.
  const text = event.clipboardData?.getData("text/plain")?.trim() ?? "";
  if (!text || /[\r\n]/.test(text) || !isAbsolutePathText(text)) return;
  event.preventDefault();
  void openTypedPath(activeIndex.value, text);
}

async function onPathEntered(index: number, text: string | null) {
  if (text?.trim()) await openTypedPath(index, text);
  focus();
}

const allowParent = computed(
  () =>
    !!ownerWorkspace.value?.cwd &&
    !ownerWorkspace.value.sandboxEnabled &&
    ownerIsActive.value &&
    !appStore.isRemoteTransport &&
    !isPeerWindow() &&
    typeof window.strideterm?.commanderParent === "function",
);
const workspacePath = computed(
  () => rootRelativePath(store.rootPath, ownerWorkspace.value?.cwd || "", platform.value) ?? "",
);
watch(
  () => ownerWorkspace.value?.sandboxEnabled,
  (isolated) => {
    const cwd = ownerWorkspace.value?.cwd;
    if (!isolated || !cwd || !ownerIsActive.value) return;
    if (copied.value?.remote) copied.value = null;
    if (workspacePath.value) void store.init(cwd);
    else
      panels.value.forEach((panel, index) => {
        if (panel.remote) void switchSource(index);
      });
  },
);
let requestingParent = false;

async function forgetFolderAccess() {
  const cwd = ownerWorkspace.value?.cwd;
  if (
    !cwd ||
    !allowParent.value ||
    requestingParent ||
    store.uploadStatus ||
    store.transfer?.running ||
    !window.strideterm.commanderForgetFolders
  )
    return false;
  requestingParent = true;
  try {
    if (editorOpen.value && !(await closeEditor())) return false;
    await window.strideterm.commanderForgetFolders();
    if (!ownerIsActive.value || ownerWorkspace.value?.cwd !== cwd) return false;
    closeCompare();
    closeQuickView();
    copied.value = null;
    store.clearClipboard();
    if (store.rootPath !== cwd) await store.init(cwd);
    return true;
  } catch (error) {
    pathFailed("Cannot forget folder access", error instanceof Error ? error.message : String(error));
    return false;
  } finally {
    requestingParent = false;
    if (ownerIsActive.value) focus();
  }
}

async function openParent(index: number, drive = false) {
  const panel = panels.value[index];
  const rootBefore = store.rootPath;
  const pathBefore = panel.path;
  if (atDrive.value) {
    if (drive && pathBefore) await go(index, "", pathBefore.split("/")[0]);
    return;
  }
  if (!allowParent.value || requestingParent || store.uploadStatus || store.transfer?.running) return;
  requestingParent = true;
  try {
    if (editorOpen.value && !(await closeEditor())) return;
    const parent = await window.strideterm.commanderParent?.(rootBefore, drive);
    if (
      !parent ||
      !allowParent.value ||
      store.rootPath !== rootBefore ||
      panels.value[index] !== panel ||
      panel.path !== pathBefore
    )
      return;
    const child = rootRelativePath(parent, rootBefore, platform.value);
    if (!child) throw new Error("Cannot locate the original folder.");
    closeCompare();
    closeQuickView();
    store.clearClipboard();
    // Both sides use one base for file operations. Keep the opposite side in its
    // original directory and select the folder we just left on the moving side.
    const otherPanel = panels.value[1 - index];
    const otherPath = otherPanel.remote ? "" : otherPanel.path ? child + "/" + otherPanel.path : child;
    retainedRemote = otherPanel.remote ? { root: parent, index: 1 - index, panel: otherPanel } : null;
    rememberCommanderRoot(parent, {
      paths: index === 0 ? ["", otherPath] : [otherPath, ""],
      cursors: index === 0 ? [child.split("/")[0], null] : [null, child.split("/")[0]],
      active: index === 0 ? 0 : 1,
    });
    // init switches the root synchronously. Don't block the next Backspace
    // while the tree and Git status are still loading for the previous level.
    void store.init(parent).catch((error: unknown) => {
      if (store.rootPath === parent)
        pathFailed("Cannot open parent folder", error instanceof Error ? error.message : String(error));
    });
  } catch (error) {
    pathFailed("Cannot open parent folder", error instanceof Error ? error.message : String(error));
  } finally {
    requestingParent = false;
    if (ownerIsActive.value) focus();
  }
}

function goUp(index: number) {
  const panel = panels.value[index];
  if (!panel.path) return panel.remote ? undefined : void openParent(index);
  void go(index, parentPath(panel.path), panel.path);
}

function stepHistory(index: number, delta: -1 | 1) {
  const panel = panels.value[index];
  const next = panel.historyIndex + delta;
  if (next < 0 || next >= panel.history.length) return;
  const from = panel.path;
  panel.historyIndex = next;
  const target = panel.history[next];
  void go(index, target, delta < 0 && parentPath(from) === target ? from : null, false);
}

function endSearch() {
  searchText.value = "";
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = null;
}

function armSearchTimer() {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(endSearch, SEARCH_TIMEOUT_MS);
}

function searchTo(prefix: string) {
  const found = searchRowIndex(rowsByPanel.value[activeIndex.value], prefix);
  if (found < 0) return;
  searchText.value = prefix;
  moveCursor(found);
}

function setActive(index: 0 | 1) {
  narrowShowsView.value = false;
  if (activeIndex.value === index) return;
  endSearch();
  activeIndex.value = index;
  selecting.value = false;
  remember();
}

function showPanel(index: 0 | 1) {
  setActive(index);
  narrowShowsView.value = false;
}

watch(
  () => store.rootPath,
  (path, previous) => {
    if (previous) remember(previous);
    if (!path) return;
    const saved = rootMemory.get(path);
    selecting.value = false;
    panels.value = [
      newPanel(0, saved?.paths[0] ?? (previous ? "" : store.currentPath)),
      newPanel(1, saved?.paths[1] ?? ""),
    ];
    panels.value.forEach((panel, index) => (panel.marked = commanderMarksFor(path, index, panel.path)));
    activeIndex.value = saved?.active ?? 0;
    if (retainedRemote?.root === path) panels.value[retainedRemote.index] = retainedRemote.panel;
    retainedRemote = null;
    panels.value.forEach((panel, index) => void load(panel, saved?.cursors[index] ?? null, !panel.remote));
  },
  { immediate: true },
);

watch(
  () => store.listingRevision,
  () => {
    for (const panel of panels.value) if (!panel.remote) void load(panel);
  },
);

function whenStoreIdle(): Promise<void> {
  if (!store.loading) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = watch(
      () => store.loading,
      (busy) => {
        if (busy) return;
        stop();
        resolve();
      },
    );
  });
}

watch(
  () => [store.rootPath, activeIndex.value, panels.value[activeIndex.value]?.path, remoteActive.value] as const,
  async ([rootPath, , path]) => {
    if (remoteActive.value || !rootPath || store.currentPath === path) return;
    await whenStoreIdle();
    const current = panels.value[activeIndex.value]?.path;
    if (remoteActive.value || store.rootPath !== rootPath || current !== path || store.currentPath === path) return;
    await store.navigate(path).catch((err: unknown) => {
      rlog("warn", "file-commander: syncing the folder failed", { path, err: (err as Error)?.message || String(err) });
    });
  },
);

function moveCursor(to: number) {
  const rows = rowsByPanel.value[activeIndex.value];
  if (!rows.length) return;
  panels.value[activeIndex.value].cursor = Math.min(Math.max(to, 0), rows.length - 1);
}

function pageSize() {
  return panelRefs[activeIndex.value]?.pageSize() ?? 10;
}

function toggleMark(panel: PanelState, row: CommanderRow | undefined) {
  if (!row || row.parent) return;
  panel.anchor = row.key;
  if (panel.marked.has(row.key)) panel.marked.delete(row.key);
  else panel.marked.add(row.key);
}

function openRow(index: number, row: CommanderRow | undefined) {
  if (!row) return;
  if (row.parent) goUp(index);
  else if (row.entry?.kind === "directory") void go(index, row.entry.relativePath);
  else void openQuickView();
}

async function openQuickView() {
  if (editorOpen.value && !(await closeEditor())) return;
  closeCompare();
  hideTerminal();
  quickViewOpen.value = true;
  narrowShowsView.value = true;
}

function closeQuickView() {
  quickViewOpen.value = false;
  narrowShowsView.value = false;
}

function toggleQuickView() {
  if (quickViewOpen.value) closeQuickView();
  else void openQuickView();
}

let quickViewTimer: ReturnType<typeof setTimeout> | null = null;
let quickViewToken = 0;

// Cache only the last few image sources in this pane. A refresh also invalidates
// files replaced in-place with the same timestamp and length.
const recentImages = new Map<string, string>();
function imageKey(entry: CommanderEntry) {
  return JSON.stringify([
    store.rootPath,
    source.value.remote?.workspaceId,
    source.value.remote?.panelId,
    entry.relativePath,
    entry.modifiedAt,
    entry.size,
  ]);
}

function rememberImage(key: string, src: string) {
  if (src.length > 1024 * 1024) return;
  recentImages.delete(key);
  recentImages.set(key, src);
  if (recentImages.size > 8) recentImages.delete(recentImages.keys().next().value!);
}

async function runQuickView() {
  const token = ++quickViewToken;
  const requestRoot = store.rootPath;
  const entry = cursorEntry.value;
  if (!entry) {
    quickView.value = { status: "none", name: cursorRow.value?.parent ? ".." : "" };
    return;
  }
  if (entry.kind === "directory") {
    quickView.value = { status: "directory", name: entry.name };
    return;
  }
  const key = imageKey(entry);
  const cached = recentImages.get(key);
  if (cached) {
    quickView.value = { status: "image", name: entry.name, src: cached };
    return;
  }
  quickView.value = { status: "loading", name: entry.name };
  try {
    const host = source.value.remote;
    if (host) {
      const preview = await window.strideterm.sshFilePreview({
        ...sshTarget(host),
        path: remotePath(entry.relativePath),
      });
      if (token !== quickViewToken || requestRoot !== store.rootPath) return;
      if (preview.kind === "image") {
        rememberImage(key, preview.src);
        quickView.value = { status: "image", name: entry.name, src: preview.src };
      } else if (preview.kind === "text") {
        quickView.value = { status: "text", name: entry.name, content: preview.text.slice(0, QUICK_VIEW_MAX_CHARS) };
      } else quickView.value = { status: "binary", name: entry.name };
      return;
    }
    const result = await store.fetchPreview(entry.relativePath);
    if (token !== quickViewToken || requestRoot !== store.rootPath) return;
    if (result.kind === "text") {
      quickView.value = { status: "text", name: entry.name, content: result.content.slice(0, QUICK_VIEW_MAX_CHARS) };
    } else if (result.kind === "image") {
      const src = result.imageSrc;
      if (!src || (!src.startsWith("data:image/") && !(src.startsWith("file:") && !appStore.isRemoteTransport))) {
        quickView.value = { status: "error", name: entry.name, message: "No image preview available for this file." };
        return;
      }
      rememberImage(key, src);
      quickView.value = { status: "image", name: entry.name, src };
    } else if (result.kind === "empty") {
      quickView.value = { status: "empty", name: entry.name };
    } else if (result.kind === "error") {
      quickView.value = { status: "error", name: entry.name, message: result.content };
    } else {
      quickView.value = { status: "binary", name: entry.name };
    }
  } catch (err) {
    if (token !== quickViewToken || requestRoot !== store.rootPath) return;
    const message = (err as Error)?.message || "Failed to load preview";
    quickView.value = { status: "error", name: entry.name, message };
    rlog("warn", "file-commander: quick view failed", { path: entry.relativePath, err: message });
  }
}

watch(
  () =>
    [
      quickViewOpen.value,
      cursorRow.value?.key ?? null,
      store.rootPath,
      store.listingRevision,
      panels.value[activeIndex.value]?.remote?.panelId,
    ] as const,
  (next, previous) => {
    if (quickViewTimer) clearTimeout(quickViewTimer);
    quickViewTimer = null;
    // Invalidate immediately, including while waiting for a held arrow key to settle.
    quickViewToken += 1;
    if (previous && (previous[2] !== next[2] || previous[3] !== next[3])) recentImages.clear();
    if (!next[0]) {
      quickView.value = { status: "none", name: "" };
      return;
    }
    const entry = cursorEntry.value;
    if (!previous?.[0] || (entry && recentImages.has(imageKey(entry)))) {
      void runQuickView();
      return;
    }
    const photo = /\.(?:avif|bmp|gif|heic|heif|ico|jpe?g|png|svg|tiff?|webp)$/i.test(entry?.name ?? "");
    quickViewTimer = setTimeout(() => void runQuickView(), photo ? 32 : QUICK_VIEW_DELAY_MS);
  },
);

function renameCursor() {
  if (source.value.remote && cursorEntry.value)
    return sftp.prompt(source.value.remote, source.value.path, cursorEntry.value);
  if (cursorEntry.value) fmRename?.(cursorEntry.value);
}

function deleteCursor() {
  if (source.value.remote && deleteTarget.value) return void sftp.remove(source.value.remote, deleteTarget.value);
  if (deleteTarget.value) fmDelete?.(deleteTarget.value);
  else if (deleteProblem.value) void store.notifyOpError("Cannot delete", deleteProblem.value);
}

function createFolder() {
  // F7 needs only the destination, which is already known during a refresh.
  if (!store.rootPath || source.value.error) {
    void store.notifyOpError("Cannot create folder", source.value.error || "No folder is open.");
    return;
  }
  if (source.value.remote) {
    if (!source.value.loading) sftp.prompt(source.value.remote, source.value.path);
    return;
  }
  fmCreateDir?.(source.value.path);
}

async function openInEditor(entry: CommanderEntry) {
  if (source.value.remote) {
    remoteEditor.value = { host: source.value.remote, path: remotePath(entry.relativePath) };
    return;
  }
  if (/\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp)$/i.test(entry.name)) {
    annotation.value = { entry, rootPath: store.rootPath };
    return;
  }
  if (editorOpen.value && store.selectedEntry?.relativePath !== entry.relativePath && !(await closeEditor())) return;
  quickViewOpen.value = false;
  closeCompare();
  hideTerminal();
  const alreadyOpen = store.editorTabs.some((tab) => tab.entry.relativePath === entry.relativePath);
  editorOpen.value = true;
  narrowShowsView.value = true;
  try {
    await store.selectEntry(entry);
    if (!alreadyOpen) editorCreatedTab = entry.relativePath;
    if (!store.editMode && (store.preview?.kind === "text" || store.preview?.kind === "empty")) await store.startEdit();
  } catch (err) {
    const message = (err as Error)?.message || String(err);
    rlog("warn", "file-commander: opening the editor failed", { path: entry.relativePath, err: message });
    void store.notifyOpError("Could not open the file", message);
  }
}

// A tab the commander opened closes with its editor (asking first when it has unsaved changes); a tab the user already had open stays.
async function closeEditor(): Promise<boolean> {
  const path = editorCreatedTab;
  if (path && store.editorTabs.some((tab) => tab.entry.relativePath === path)) {
    if (!(await store.closeTab(path))) return false;
  }
  editorCreatedTab = null;
  editorOpen.value = false;
  narrowShowsView.value = false;
  return true;
}

async function closeEditorAndFocus() {
  if (await closeEditor()) focus();
}

function toggleEditor() {
  const entry = cursorEntry.value;
  if (editorOpen.value && (entry?.kind !== "file" || store.selectedEntry?.relativePath === entry.relativePath)) {
    void closeEditorAndFocus();
  } else if (entry?.kind === "file") {
    void openInEditor(entry);
  }
}

interface FilePopoutBridge {
  openFilePopout?: (payload: {
    rootPath: string;
    relativePath: string;
    name: string;
  }) => Promise<{ ok?: boolean; error?: string } | undefined>;
}

function popoutBridge(): FilePopoutBridge | null {
  return (window as unknown as { strideterm?: FilePopoutBridge }).strideterm ?? null;
}

// A window attached to another computer cannot pop a file out: the popout reads and writes this machine's disk.
const canPopOut = typeof popoutBridge()?.openFilePopout === "function" && !isPeerWindow();

async function popOutEditor() {
  const entry = store.selectedEntry;
  const bridge = popoutBridge();
  if (!entry || entry.kind !== "file" || !bridge?.openFilePopout) return;
  if (store.editDirty) return;
  let error: string;
  try {
    const result = await bridge.openFilePopout({
      rootPath: store.rootPath,
      relativePath: entry.relativePath,
      name: entry.name,
    });
    error = result?.error || "";
  } catch (err) {
    error = (err as Error)?.message || String(err);
  }
  if (error) {
    rlog("warn", "file-commander: pop-out failed", { path: entry.relativePath, err: error });
    void store.notifyOpError("Could not open a separate window", error);
    return;
  }
  await closeEditorAndFocus();
}

const source = computed(() => panels.value[activeIndex.value]);
const uploadPath = computed(() => source.value.path);
const other = computed(() => panels.value[activeIndex.value === 0 ? 1 : 0]);
const filterText = computed(() => source.value.filter);
function setFilter(text: string) {
  const panel = source.value;
  const key = cursorRow.value?.key;
  panel.filter = text;
  panel.anchor = null;
  const rows = rowsByPanel.value[activeIndex.value];
  const index = rows.findIndex((row) => row.key === key && !row.parent);
  const firstItem = rows.findIndex((row) => row.entry);
  panel.cursor = index >= 0 ? index : Math.max(0, firstItem);
}
const selected = computed(() => {
  if (!source.value.marked.size) return cursorEntry.value ? [cursorEntry.value] : [];
  return rowsByPanel.value[activeIndex.value].flatMap((row) =>
    row.entry && source.value.marked.has(row.key) ? [row.entry] : [],
  );
});
const selectionLabel = computed(() =>
  selected.value.length === 1 ? selected.value[0].name : `${selected.value.length} selected items`,
);
const hiddenMarks = computed(() => Math.max(0, source.value.marked.size - selected.value.length));
const hiddenWarning = "Some selected items are hidden. Clear the selection or show them first.";
const pending = ref(false);
const busy = computed(() => pending.value || !!store.transfer?.running);
const selectionProblem = computed(() => {
  if (busy.value) return "Wait for the current transfer to finish.";
  if (source.value.loading || source.value.error) return "Source folder unavailable.";
  if (hiddenMarks.value) return hiddenWarning;
  return "";
});
const deleteProblem = computed(
  () => selectionProblem.value || (selected.value.length > 1 ? "Select just one item to delete." : ""),
);
const deleteTarget = computed(() => (deleteProblem.value ? null : (selected.value[0] ?? null)));
const remoteMoveReason = "SFTP supports copying with F5. Verify the copy before deleting the original.";
const crossHostReason = "Copy via a local panel to transfer between SFTP locations.";
const moveProblem = computed(() =>
  source.value.remote || other.value.remote ? remoteMoveReason : transferProblem.value,
);
const transferProblem = computed(
  () =>
    selectionProblem.value ||
    (other.value.loading || other.value.error
      ? "Target folder unavailable."
      : source.value.remote && other.value.remote
        ? crossHostReason
        : source.value.remote || other.value.remote
          ? ""
          : store.transferProblem(selected.value, other.value.path)),
);
const transferable = computed(() => selected.value.length > 0 && !transferProblem.value);
const scope = computed(() =>
  JSON.stringify([ownerWorkspace.value?.profileId, ownerWorkspace.value?.id, props.hostViewId, store.rootPath]),
);
function locationLabel(path: string, host?: RemoteSource) {
  if (host) return host.label + ":" + remotePath(path);
  return path ? (rootName.value === "/" ? "/" : rootName.value + "/") + path : rootName.value;
}

// Keep the source independent of the cursor and destination after Tab or navigation.
type CopiedSelection = { path: string; entries: CommanderEntry[]; remote?: RemoteSource };
const copied = ref<CopiedSelection | null>(null);
watch(
  scope,
  () => {
    copied.value = null;
    closeCompare();
    worktreeSource.value = null;
    if (worktreeDialog.value?.open) worktreeDialog.value.close();
  },
  { flush: "sync" },
);

function copySelection() {
  copied.value = null;
  store.clearClipboard();
  if (selectionProblem.value) {
    void store.notifyOpError("Cannot copy", selectionProblem.value);
    return;
  }
  if (selected.value.length)
    copied.value = { path: source.value.path, entries: [...selected.value], remote: source.value.remote };
}

async function transferSelected(op: "copy" | "move", dropPath?: string, paste?: CopiedSelection) {
  if (busy.value) return;
  const panel = source.value;
  const target = paste ? panel : other.value;
  const entries = paste?.entries ?? selected.value;
  const targetDir = dropPath ?? target.path;
  const verb = op === "copy" ? "Copy" : "Move";
  const sending = paste ? paste.remote : panel.remote;
  const receiving = target.remote;
  const host = sending ?? receiving;
  const problem = host
    ? op === "move"
      ? remoteMoveReason
      : sending && receiving
        ? crossHostReason
        : paste
          ? ""
          : selectionProblem.value
    : paste
      ? store.transferProblem(entries, targetDir)
      : dropPath === undefined
        ? transferProblem.value
        : selectionProblem.value || store.transferProblem(entries, targetDir);
  if (problem) {
    await store.notifyOpError(verb + " not possible", problem);
    return;
  }
  if (!entries.length || target.loading || target.error) return;
  const requestScope = scope.value;
  const fromToken = panel.loadToken;
  const toToken = target.loadToken;
  const marks = panel.marked;
  const current = () =>
    root.value &&
    scope.value === requestScope &&
    panel === source.value &&
    target === (paste ? source.value : other.value) &&
    fromToken === panel.loadToken &&
    toToken === target.loadToken &&
    (paste
      ? copied.value === paste
      : !hiddenMarks.value &&
        selected.value.length === entries.length &&
        selected.value.every((entry, index) => entry === entries[index]));
  pending.value = true;
  try {
    if (host) {
      const from = paste?.path ?? panel.path;
      const direction = sending ? "download" : "upload";
      const what = entries.length === 1 ? entries[0].name : entries.length + " items";
      const confirmed = await appStore.confirmInApp({
        title: (sending ? "Download " : "Upload ") + what,
        message: locationLabel(from, sending) + " → " + locationLabel(targetDir, receiving),
        confirmLabel: sending ? "Download" : "Upload",
        cancelLabel: "Cancel",
        danger: false,
      });
      if (!confirmed || !current()) return;
      const started = await sftp.transfer(
        host,
        {
          ...sshTarget(host),
          direction,
          localRoot: store.rootPath,
          localDirectory: sending ? targetDir : from,
          remoteDirectory: remotePath(sending ? from : targetDir),
          names: entries.map((entry) => entry.name),
        },
        () => !!current(),
      );
      if (started && paste && copied.value === paste) copied.value = null;
      return;
    }
    const listing = await store.listDirectory(targetDir);
    if (!current()) {
      if (root.value)
        await store.notifyOpError(verb + " cancelled", "The folder or selection changed. Review it and try again.");
      return;
    }
    const keyOf = (name: string) => (platform.value === "win32" ? name.toLowerCase() : name);
    const existing = new Set(listing.entries.map((entry) => keyOf(entry.name)));
    const collisions = entries.filter((entry) => existing.has(keyOf(entry.name)));
    const what = entries.length === 1 ? '"' + entries[0].name + '"' : entries.length + " items";
    const route =
      locationLabel(paste?.path ?? panel.path) +
      " → " +
      locationLabel(targetDir) +
      (listing.truncated ? "\nOnly part of this folder could be checked for matching names." : "");
    const policy = op === "copy" ? "Existing names get a separate copy." : "Files with matching names cannot be moved.";
    const skip = new Set<string>();
    if (collisions.length) {
      const choice = await conflicts.value?.choose(op, route, entries, collisions);
      if (!choice) return;
      for (const path of choice) skip.add(path);
    } else {
      const confirmed = await appStore.confirmInApp({
        title: verb + " " + what,
        message: route + "\n\n" + policy,
        confirmLabel: verb,
        cancelLabel: "Cancel",
        danger: false,
      });
      if (!confirmed) return;
    }
    if (!current()) {
      if (root.value)
        await store.notifyOpError(verb + " cancelled", "The folder or selection changed. Review it and try again.");
      return;
    }
    const done = await store.transferEntries(op, entries, targetDir, requestScope, skip);
    if (paste) {
      if (copied.value === paste && done.length) copied.value = null;
      for (const side of panels.value) {
        if (side.path === paste.path) for (const key of done) side.marked.delete(key);
      }
    } else for (const key of done) marks.delete(key);
  } catch (err) {
    await store.notifyOpError(verb + " failed", (err as Error)?.message || String(err));
  } finally {
    pending.value = false;
    if (root.value && source.value === panel && document.activeElement === document.body) focus();
  }
}

function activeFolder(): string {
  const root = store.rootPath.replace(/\\/g, "/");
  const path = panels.value[activeIndex.value].path;
  return path ? `${root.replace(/\/$/, "")}/${path}` : root;
}

function releaseTerminalSession() {
  if (terminalSessionId.value && appStore.activeSessionId === terminalSessionId.value) appStore.activeSessionId = null;
}

function hideTerminal() {
  terminalOpen.value = false;
  terminalWantsFocus.value = false;
  releaseTerminalSession();
}

async function focusTerminal() {
  const sessionId = terminalSessionId.value;
  if (!sessionId) return;
  terminalWantsFocus.value = true;
  appStore.activeSessionId = sessionId;
  await nextTick();
  await nextTick();
  termStore.focusActiveTerminal();
}

async function showTerminal(): Promise<boolean> {
  if (!hostedPanel.value) return false;
  if (editorOpen.value && !(await closeEditor())) return false;
  quickViewOpen.value = false;
  closeCompare();
  terminalOpen.value = true;
  narrowShowsView.value = true;
  await focusTerminal();
  return true;
}

function toggleTerminal(): boolean {
  if (!hostedPanel.value) return false;
  if (terminalShown.value) {
    hideTerminal();
    narrowShowsView.value = false;
    focus();
  } else void showTerminal();
  return true;
}

function onTerminalFocusIn() {
  terminalWantsFocus.value = true;
  if (terminalSessionId.value) appStore.activeSessionId = terminalSessionId.value;
}

async function launchHostedTerminal(command: string, title: string, folder = activeFolder()) {
  try {
    if (!props.hostViewId) throw new Error("This Files tab cannot host a terminal.");
    if (!ownerWorkspace.value) throw new Error("This Files tab has no workspace.");
    const ownerId = ownerWorkspace.value.id;
    const viewId = await appStore.openHostedTerminal(ownerId, props.hostViewId, { cwd: folder, command, title });
    selectHostedPanel(viewId.slice(ownerId.length + 1));
    await showTerminal();
  } catch (err) {
    const message = (err as Error)?.message || String(err);
    rlog("warn", "file-commander: opening a terminal failed", { path: folder, command, err: message });
    void store.notifyOpError("Could not open a terminal", message);
  }
}

function openTerminal(key = lastShellKey.value, folder = activeFolder()) {
  if (remoteActive.value) return;
  const shell = shells.value.find((item) => item.key === key) ?? shells.value[0];
  if (!shell) return launchHostedTerminal("", "", folder);
  writeStored(SHELL_STORAGE_KEY, shell.key);
  lastShellKey.value = shell.key;
  return launchHostedTerminal(shell.command, `${shell.icon} ${shell.label}`.trim(), folder);
}

function openTerminalAt(folder: string) {
  return openTerminal(lastShellKey.value, folder);
}

function openAgent(key = lastAgentKey.value, folder = activeFolder()) {
  if (remoteActive.value) return;
  const agent = agents.value.find((item) => item.key === key) ?? agents.value[0];
  if (!agent) return;
  writeStored(AGENT_STORAGE_KEY, agent.key);
  lastAgentKey.value = agent.key;
  return launchHostedTerminal(agent.command, `${agent.icon} ${agent.label}`.trim(), folder);
}

function openAgentAt(folder: string) {
  return openAgent(lastAgentKey.value, folder);
}

function selectHosted(panelId: string) {
  selectHostedPanel(panelId);
  void focusTerminal();
}

function closeHostedTerminal(panelId: string) {
  const workspace = ownerWorkspace.value;
  if (!workspace) return;
  const closingSelected = panelId === hostedPanel.value?.panel.id;
  if (closingSelected) {
    terminalWantsFocus.value = false;
    releaseTerminalSession();
  }
  if (hostedPanels.value.length <= 1) narrowShowsView.value = false;
  appStore.closeTab(`${workspace.id}:${panelId}`);
  focus();
}

async function moveHostedToTab() {
  const hosted = hostedPanel.value;
  if (!hosted) return;
  const panelId = hosted.panel.id;
  try {
    await appStore.moveHostedTerminalToTab(hosted.workspaceId, panelId);
  } catch (err) {
    const message = (err as Error)?.message || String(err);
    rlog("warn", "file-commander: moving the terminal to a tab failed", { panelId, err: message });
    void store.notifyOpError("Could not move the terminal to a tab", message);
  }
}

watch(
  () => appStore.hostedTerminalReveal,
  (request) => {
    if (!request || !hostedPanels.value.some((p) => p.id === request.panelId)) return;
    appStore.hostedTerminalReveal = null;
    selectHostedPanel(request.panelId);
    void showTerminal();
  },
  { immediate: true },
);

watch(
  [terminalShown, () => !props.narrow || narrowShowsView.value, terminalSessionId, ownerIsActive] as const,
  ([shown, onScreen, sessionId, isActive]) => {
    if (shown && onScreen && sessionId && props.hostViewId && isActive) {
      appStore.hostedTerminal = { hostViewId: props.hostViewId, sessionId };
    } else if (isActive || appStore.hostedTerminal?.sessionId === sessionId) {
      appStore.hostedTerminal = null;
    }
  },
  { immediate: true },
);

function closeCompare() {
  compareToken += 1;
  if (!compareOpen.value) return;
  compareOpen.value = false;
  narrowShowsView.value = false;
}

function refuseCompare(message: string) {
  void store.notifyOpError("Cannot compare", message);
}

type ComparisonFile = { rootPath: string; relativePath: string; label?: string };

function openWorktreeChooser(index: number) {
  const dialog = worktreeDialog.value;
  const cwd = ownerWorkspace.value?.cwd;
  const prefix = cwd ? rootRelativePath(store.rootPath, cwd, platform.value) : null;
  if (!dialog || dialog.open || !cwd || prefix === null || !worktreeTargets.value.length) return;
  setActive(index as 0 | 1);
  const entry = cursorEntry.value;
  const folder = prefix ? prefix + "/" : "";
  if (source.value.remote || entry?.kind !== "file" || !entry.relativePath.startsWith(folder)) {
    refuseCompare("Put the cursor on a file in this workspace.");
    return;
  }
  const relativePath = entry.relativePath.slice(folder.length);
  worktreeSource.value = {
    rootPath: cwd,
    relativePath,
    label: `${ownerWorkspace.value?.name || cwd}/${relativePath}`,
  };
  worktreeTargetPath.value = "";
  dialog.showModal();
}

function closeWorktreeChooser() {
  worktreeSource.value = null;
  worktreeDialog.value?.close();
  focus();
}

function compareWorktree() {
  const file = worktreeSource.value;
  const path = worktreeTargetPath.value;
  const target = worktreeTargets.value.find((candidate) => candidate.path === path);
  closeWorktreeChooser();
  if (!file || !target) return;
  void openComparison(
    file,
    { rootPath: target.path, relativePath: file.relativePath, label: `${target.label}/${file.relativePath}` },
    () =>
      ownerWorkspace.value?.cwd === file.rootPath &&
      worktreeTargets.value.some((candidate) => candidate.path === target.path),
  );
}

async function compareFiles() {
  if (source.value.remote || other.value.remote) return refuseCompare("Compare requires two local panels.");
  if (hiddenMarks.value) return refuseCompare(hiddenWarning);
  const index = activeIndex.value;
  const panel = panels.value[index];
  const marked = rowsByPanel.value[index].filter((row) => row.entry && panel.marked.has(row.key));
  let pair: [CommanderEntry, CommanderEntry];
  if (marked.length) {
    if (marked.length !== 2 || marked.some((row) => row.entry!.kind !== "file")) {
      refuseCompare("Mark exactly two files, or none to compare the cursor file with its namesake in the other panel.");
      return;
    }
    pair = [marked[0].entry!, marked[1].entry!];
  } else {
    const entry = cursorEntry.value;
    if (!entry || entry.kind !== "file") {
      refuseCompare("Put the cursor on a file to compare.");
      return;
    }
    const other = panels.value[index === 0 ? 1 : 0].entries.find(
      (item) => item.kind === "file" && item.name === entry.name,
    );
    if (!other) {
      refuseCompare(`The other panel's folder has no file named "${entry.name}".`);
      return;
    }
    pair = index === 0 ? [entry, other] : [other, entry];
  }
  const rootPath = store.rootPath;
  await openComparison(
    { rootPath, relativePath: pair[0].relativePath },
    { rootPath, relativePath: pair[1].relativePath },
  );
}

async function openComparison(left: ComparisonFile, right: ComparisonFile, targetAvailable = () => true) {
  const requestScope = scope.value;
  const token = ++compareToken;
  if (editorOpen.value && !(await closeEditor())) return;
  if (token !== compareToken || requestScope !== scope.value || !targetAvailable()) return;
  quickViewOpen.value = false;
  hideTerminal();
  const leftLabel = left.label ?? left.relativePath;
  const rightLabel = right.label ?? right.relativePath;
  const title = `Compare: ${leftLabel} ↔ ${rightLabel}`;
  compareView.value = { status: "loading", title };
  compareOpen.value = true;
  narrowShowsView.value = true;
  try {
    const [leftContent, rightContent] = await Promise.all(
      [left, right].map((item) => store.readFileText(item.relativePath, item.rootPath)),
    );
    if (token !== compareToken) return;
    if (!targetAvailable()) {
      closeCompare();
      return;
    }
    compareView.value = {
      status: "ready",
      title,
      payload: {
        leftLabel,
        rightLabel,
        leftContent,
        rightContent,
        language: guessLanguageFromPath(right.relativePath),
        ok: true,
      },
    };
  } catch (err) {
    if (token !== compareToken) return;
    const message = (err as Error)?.message || String(err);
    rlog("warn", "file-commander: compare failed", { files: [left.relativePath, right.relativePath], err: message });
    closeCompare();
    void store.notifyOpError("Could not compare the files", message);
  }
}

function swapPanels() {
  panels.value = [panels.value[1], panels.value[0]];
  remember();
  rememberCommanderSorts(panels.value);
}

const markMaskDialog = ref<HTMLDialogElement | null>(null);
const markMaskInput = ref<HTMLInputElement | null>(null);
const markMask = ref("*");
const markMaskAction = ref<"select" | "deselect">("select");
let markMaskTarget: { panel: PanelState; token: number } | null = null;

function openMarkMask(action: "select" | "deselect", panel: PanelState) {
  if (!markMaskDialog.value || markMaskDialog.value.open) return;
  markMaskAction.value = action;
  markMaskTarget = { panel, token: panel.loadToken };
  markMaskDialog.value.showModal();
  markMaskInput.value?.focus();
  markMaskInput.value?.select();
}

function closeMarkMask() {
  markMaskTarget = null;
  markMaskDialog.value?.close();
  focus();
}

function applyMarkMask() {
  const panel = source.value;
  const mask = Array.from(markMask.value, (character) => character.toLowerCase());
  if (!mask.length) return;
  if (markMaskTarget?.panel === panel && markMaskTarget.token === panel.loadToken && !panel.loading && !panel.error) {
    for (const row of rowsByPanel.value[activeIndex.value]) {
      if (!row.entry || !matchesFilenameMask(row.entry.name, mask)) continue;
      if (markMaskAction.value === "select") panel.marked.add(row.key);
      else panel.marked.delete(row.key);
    }
  }
  closeMarkMask();
}

function matchesFilenameMask(name: string, mask: readonly string[]): boolean {
  // Retry from the latest * instead of compiling the user input as a regular expression.
  const characters = Array.from(name, (character) => character.toLowerCase());
  let index = 0;
  let pattern = 0;
  let star = -1;
  let match = 0;
  while (index < characters.length) {
    if (mask[pattern] === "*") {
      star = pattern++;
      match = index;
    } else if (mask[pattern] === "?" || mask[pattern] === characters[index]) {
      pattern++;
      index++;
    } else if (star >= 0) {
      pattern = star + 1;
      index = ++match;
    } else return false;
  }
  return mask.slice(pattern).every((character) => character === "*");
}

function handleMarkingKey(event: KeyboardEvent, panel: PanelState, rows: CommanderRow[], cursor: number): boolean {
  const plain = !event.ctrlKey && !event.metaKey;
  const available = !panel.loading && !panel.error;
  const all = !plain && event.key.toLowerCase() === "a";
  const invert = plain && (event.code === "NumpadMultiply" || (!searchText.value && event.key === "*"));
  if (all || invert) {
    endSearch();
    if (all && event.shiftKey) panel.marked.clear();
    else if (available) {
      for (const row of rows) {
        if (!row.entry) continue;
        if (invert && panel.marked.has(row.key)) panel.marked.delete(row.key);
        else panel.marked.add(row.key);
      }
    }
    return true;
  }
  if (!plain) return false;
  const plus = event.code === "NumpadAdd" || (!searchText.value && event.key === "+");
  const minus = event.code === "NumpadSubtract" || (!searchText.value && event.key === "-");
  if (plus || minus) {
    endSearch();
    if (available) openMarkMask(plus ? "select" : "deselect", panel);
    return true;
  }
  if (!event.shiftKey) return false;
  let destination: number;
  switch (event.key) {
    case "ArrowUp":
      destination = cursor - 1;
      break;
    case "ArrowDown":
      destination = cursor + 1;
      break;
    case "Home":
      destination = 0;
      break;
    case "End":
      destination = rows.length - 1;
      break;
    case "PageUp":
      destination = cursor - pageSize();
      break;
    case "PageDown":
      destination = cursor + pageSize();
      break;
    default:
      return false;
  }
  endSearch();
  if (available) {
    moveCursor(destination);
    const end = cursorOf(activeIndex.value);
    for (const row of rows.slice(Math.min(cursor, end), Math.max(cursor, end) + 1)) {
      if (row.entry) panel.marked.add(row.key);
    }
    panel.anchor = rows[cursor]?.key ?? null;
  }
  return true;
}

function handleKey(event: KeyboardEvent): boolean {
  const target = event.target as HTMLElement | null;
  if (isTextEntryTarget(target) || target?.closest?.(".fce__body, .fct")) return false;
  if (macKeyboard && event.metaKey && !event.ctrlKey && !event.shiftKey) {
    const key = event.key.toLowerCase();
    if ((key === "v" || event.code === "KeyV") && copied.value) {
      if (!event.repeat) void transferSelected(event.altKey ? "move" : "copy", undefined, copied.value);
      return true;
    }
    if (!event.altKey) {
      switch (key) {
        case "backspace":
          return true;
        case "arrowup":
          goUp(activeIndex.value);
          return true;
        case "arrowdown":
          openRow(activeIndex.value, cursorRow.value ?? undefined);
          return true;
        case "y":
          toggleQuickView();
          return true;
        case "c":
          copySelection();
          return true;
      }
    }
  }
  if (isNewFolderKey(event)) {
    if (!event.repeat) createFolder();
    return true;
  }
  if (event.altKey) {
    if (event.ctrlKey || event.metaKey || event.shiftKey) return false;
    if (event.key === "F1" || event.key === "F2") {
      const side = event.key === "F1" ? 0 : 1;
      showPanel(side);
      void nextTick(() => panelRefs[side]?.openSources());
      return true;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      stepHistory(activeIndex.value, event.key === "ArrowLeft" ? -1 : 1);
      return true;
    }
    return false;
  }
  const index = activeIndex.value;
  const panel = panels.value[index];
  const rows = rowsByPanel.value[index];
  const row = rows[cursorOf(index)];
  const cursor = cursorOf(index);
  const key = event.key;
  const onButton = !!target?.closest?.("button");

  const plain = !event.ctrlKey && !event.metaKey;
  if (handleMarkingKey(event, panel, rows, cursor)) return true;
  if (plain && key.length === 1 && key !== " ") {
    searchTo(searchText.value + key);
    armSearchTimer();
    return true;
  }
  if (plain && key === "Backspace" && searchText.value) {
    const prefix = searchText.value.slice(0, -1);
    if (prefix) {
      searchTo(prefix);
      armSearchTimer();
    } else endSearch();
    return true;
  }
  if (searchText.value && !["Shift", "Control", "Alt", "Meta"].includes(key)) {
    const wasEscape = key === "Escape";
    endSearch();
    if (wasEscape) return true;
  }

  if (event.ctrlKey || event.metaKey) {
    if (event.shiftKey) {
      switch (key.toLowerCase()) {
        case "t":
          void openTerminal();
          return true;
        case "d":
          void compareFiles();
          return true;
      }
      return false;
    }
    switch (key.toLowerCase()) {
      case "f3":
        onSort(index, "name");
        return true;
      case "f4":
        onSort(index, "ext");
        return true;
      case "f5":
        onSort(index, "modified");
        return true;
      case "f6":
        onSort(index, "size");
        return true;
      case "l":
        void panelRefs[index]?.startPathEdit();
        return true;
      case "arrowleft":
      case "arrowright": {
        const destination = key === "ArrowLeft" ? 0 : 1;
        if (destination === index || panel.loading || panel.error) return true;
        const path = row?.parent
          ? parentPath(panel.path)
          : row?.entry?.kind === "directory"
            ? row.entry.relativePath
            : panel.path;
        if (panels.value[destination].remote?.panelId !== panel.remote?.panelId)
          void switchSource(destination, panel.remote, path);
        else if (panels.value[destination].path !== path) void go(destination, path);
        return true;
      }
      case "pagedown":
        if (row?.entry?.kind === "directory") void go(index, row.entry.relativePath);
        return true;
      case "r":
        refreshRemote();
        void store.refresh();
        return true;
      case "u":
        swapPanels();
        return true;
      case "\\":
        if (panel.remote) void go(index, "");
        else void go(index, workspacePath.value);
        return true;
      case "q":
        toggleQuickView();
        return true;
      case "o":
        return toggleTerminal();
      case "pageup":
        goUp(index);
        return true;
    }
    return false;
  }

  if (event.shiftKey && key === "F6") {
    renameCursor();
    return true;
  }
  if (event.shiftKey && key === "F4") {
    if (panel.remote) remoteCreateFile();
    else if (!panel.loading && !panel.error) fmCreateFile?.(panel.path);
    return true;
  }
  // An unsupported modified key must never fall through to a destructive operation.
  if (event.shiftKey && (key === "Delete" || /^F[2-8]$/.test(key))) return false;

  switch (key) {
    case "ArrowDown":
      moveCursor(cursor + 1);
      return true;
    case "ArrowUp":
      moveCursor(cursor - 1);
      return true;
    case "Home":
      moveCursor(0);
      return true;
    case "End":
      moveCursor(rows.length - 1);
      return true;
    case "PageDown":
      moveCursor(cursor + pageSize());
      return true;
    case "PageUp":
      moveCursor(cursor - pageSize());
      return true;
    case "Enter":
      if (onButton) return false;
      openRow(index, row);
      return true;
    case "Backspace":
      goUp(index);
      return true;
    case "Tab":
      if (event.shiftKey) return false;
      setActive(index === 0 ? 1 : 0);
      return true;
    case "Insert":
      toggleMark(panel, row);
      moveCursor(cursor + 1);
      return true;
    case " ":
      if (onButton) return false;
      toggleMark(panel, row);
      moveCursor(cursor + 1);
      return true;
    case "F2":
      renameCursor();
      return true;
    case "F3":
      toggleQuickView();
      return true;
    case "F4":
      toggleEditor();
      return true;
    case "F5":
      void transferSelected("copy");
      return true;
    case "F6":
      void transferSelected("move");
      return true;
    case "F8":
    case "Delete":
      deleteCursor();
      return true;
    case "Escape":
      if (editorOpen.value) void closeEditorAndFocus();
      else if (quickViewOpen.value) closeQuickView();
      else if (compareOpen.value) closeCompare();
      else if (copied.value) copied.value = null;
      else return false;
      return true;
  }
  return false;
}

function onKeydown(event: KeyboardEvent) {
  if (!handleKey(event)) return;
  event.preventDefault();
  event.stopPropagation();
}

function onRootMouseDown(event: MouseEvent) {
  // Moving focus out of the source menu here would dismiss it before click.
  if ((event.target as HTMLElement | null)?.closest?.(".source")) return;
  if (!(event.target as HTMLElement | null)?.closest?.(".fct")) {
    terminalWantsFocus.value = false;
    releaseTerminalSession();
  }
  if ((event.target as HTMLElement | null)?.closest?.("button")) {
    event.preventDefault();
    root.value?.focus({ preventScroll: true });
  }
}

function onRowClick(index: number, rowIndex: number, event: MouseEvent) {
  endSearch();
  setActive(index as 0 | 1);
  const panel = panels.value[index];
  const row = rowsByPanel.value[index][rowIndex];
  if (!row) return;
  const previous = panel.cursor;
  panel.cursor = rowIndex;
  if (event.shiftKey) {
    const rows = rowsByPanel.value[index];
    const anchor = rows.findIndex((item) => item.key === panel.anchor);
    const start = anchor < 0 ? previous : anchor;
    panel.anchor = rows[start]?.key ?? null;
    for (const item of rows.slice(Math.min(start, rowIndex), Math.max(start, rowIndex) + 1)) {
      if (item.entry) panel.marked.add(item.key);
    }
    return;
  }
  if (selecting.value || event.ctrlKey || event.metaKey) {
    toggleMark(panel, row);
    return;
  }
  panel.anchor = row.key;
  if (props.narrow && (row.parent || row.entry?.kind === "directory")) openRow(index, row);
}

function onRowDblClick(index: number, rowIndex: number) {
  if (props.narrow || selecting.value) return;
  openRow(index, rowsByPanel.value[index][rowIndex]);
}

function onRowContextMenu(index: number, rowIndex: number, event: MouseEvent) {
  setActive(index as 0 | 1);
  panels.value[index].cursor = rowIndex;
  const entry = rowsByPanel.value[index][rowIndex]?.entry;
  if (entry && panels.value[index].remote) panels.value[index].marked.clear();
  if (entry) fmContextMenu?.(event, entry);
}

function onSort(index: number, column: CommanderSortKey) {
  const panel = panels.value[index];
  const key = rowsByPanel.value[index][cursorOf(index)]?.key;
  if (panel.sortBy === column) panel.sortAsc = !panel.sortAsc;
  else {
    panel.sortBy = column;
    panel.sortAsc = true;
  }
  panel.cursor = Math.max(
    0,
    rowsByPanel.value[index].findIndex((row) => row.key === key),
  );
  rememberCommanderSorts(panels.value);
}

function setPanelRef(index: number, el: unknown) {
  panelRefs[index] = (el as PanelControls | null) ?? null;
}

// Only accept a drag started by this Commander. Never take paths from an external dataTransfer.
const dragging = ref<{ panel: PanelState; token: number; key: string } | null>(null);
function startDrag(index: number, row: CommanderRow) {
  const panel = panels.value[index];
  dragging.value = null;
  if (panel !== source.value || !row.entry || selectionProblem.value) return;
  if (panel.marked.size && !panel.marked.has(row.key)) return;
  panel.cursor = rowsByPanel.value[index].indexOf(row);
  dragging.value = { panel, token: panel.loadToken, key: row.key };
}
function dropEntries(index: number, path: string, move: boolean) {
  const drag = dragging.value;
  dragging.value = null;
  if (
    !drag ||
    drag.panel !== source.value ||
    drag.token !== source.value.loadToken ||
    panels.value[index] !== other.value ||
    !selected.value.some((entry) => entry.relativePath === drag.key)
  )
    return;
  void transferSelected(move ? "move" : "copy", path);
}
function panelProps(index: number) {
  const panel = panels.value[index];
  const workspace = workspacePath.value;
  const outside = workspace && panel.path !== workspace && !panel.path.startsWith(workspace + "/");
  return {
    canUpload:
      !!store.rootPath && !store.uploadStatus && !panel.loading && !panel.error && !appStore.isMobileSession?.(),
    canDrop: dragging.value?.panel === source.value && panel === other.value && !panel.loading && !panel.error,
    canCompareWorktree: !panel.remote && !outside && worktreeTargets.value.length > 0,
    rows: rowsByPanel.value[index],
    cursor: cursorOf(index),
    marked: panel.marked,
    truncated: panel.truncated,
    active: activeIndex.value === index,
    side: index === 0 ? "left" : "right",
    path: panel.path,
    sourceWorkspaceId: ownerWorkspace.value?.id,
    sourceKind: panel.remote ? "ssh" : outside ? "drive" : "workspace",
    sourceLabel: panel.remote?.label ?? (outside ? store.rootPath : undefined),
    rootName: panel.remote ? panel.remote.label + ":" : rootName.value,
    workspaceName: ownerWorkspace.value?.cwd?.split(/[\\/]/).filter(Boolean).pop(),
    allowParent: !panel.remote && allowParent.value && !atDrive.value,
    showDrive: allowParent.value,
    sortBy: panel.sortBy,
    sortAsc: panel.sortAsc,
    loading: panel.loading,
    error: panel.error,
    search: activeIndex.value === index ? searchText.value : "",
    shells: shells.value,
    shellKey: lastShellKey.value,
    agents: agents.value,
    agentKey: lastAgentKey.value,
  } as const;
}

function panelListeners(index: number) {
  return {
    activate: () => setActive(index as 0 | 1),
    "drag-start": (row: CommanderRow) => startDrag(index, row),
    "drag-end": () => {
      dragging.value = null;
    },
    upload: (path: string, files: File[], hasDirectory: boolean) => {
      if (hasDirectory) void store.notifyOpError("Cannot upload folders", "Choose or drop individual files.");
      const host = panels.value[index].remote;
      if (host) {
        if (files.length) void sftp.upload(host, path, files);
        return;
      }
      void store.uploadFiles(files, path);
    },
    "drop-entries": (path: string, move: boolean) => dropEntries(index, path, move),
    "row-click": (rowIndex: number, event: MouseEvent) => onRowClick(index, rowIndex, event),
    "row-dblclick": (rowIndex: number) => onRowDblClick(index, rowIndex),
    "folder-contextmenu": (event: MouseEvent) => {
      setActive(index as 0 | 1);
      const panel = panels.value[index];
      if (!panel.error && store.rootPath) folderMenu?.(event, panel.path);
    },
    "row-contextmenu": (rowIndex: number, event: MouseEvent) => onRowContextMenu(index, rowIndex, event),
    sort: (column: CommanderSortKey) => onSort(index, column),
    "choose-workspace": () => void switchSource(index),
    "choose-ssh": (host: RemoteSource) => void switchSource(index, host),
    "go-root": () => void go(index, panels.value[index].remote ? "" : workspacePath.value),
    "go-up": () => goUp(index),
    "go-drive": () => void chooseDrive(index),
    "path-entered": (text: string | null) => void onPathEntered(index, text),
    "open-terminal": (key: string) => void openTerminal(key),
    compare: () => void compareFiles(),
    "compare-worktree": () => openWorktreeChooser(index),
    "open-agent": (key: string) => void openAgent(key),
  };
}

function focus() {
  nextTick(() => {
    if (terminalWantsFocus.value && terminalShown.value) void focusTerminal();
    else root.value?.focus({ preventScroll: true });
  });
}

onBeforeUnmount(() => {
  releaseTerminalSession();
  if (terminalSessionId.value && appStore.hostedTerminal?.sessionId === terminalSessionId.value) {
    appStore.hostedTerminal = null;
  }
  remember();
  if (quickViewTimer) clearTimeout(quickViewTimer);
  endSearch();
  quickViewToken += 1;
  compareToken += 1;
});

defineExpose({
  allowParent,
  forgetFolderAccess,
  toggleQuickView,
  toggleEditor,
  renameCursor,
  copyToOther: () => void transferSelected("copy"),
  transferable,
  remoteActive,
  remoteUpload,
  remoteCreateFile,
  refreshRemote,
  focus,
  createFolder,
  uploadPath,
  onKeydown,
  openInEditor,
  openTerminalAt,
  openAgentAt,
  filterText,
  setFilter,
  deleteTarget,
  deleteProblem,
  deleteCursor,
  copied,
  clearCopied: () => {
    copied.value = null;
  },
  pasteCopied: (path: string) => {
    if (copied.value) void transferSelected("copy", path, copied.value);
  },
});
</script>

<style scoped>
.fc {
  container: file-commander / inline-size;
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  outline: none;
}

.fc__main {
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.fc__main > :deep(.fm-splitpanes) {
  height: 100%;
}

.fc__single {
  height: 100%;
  min-width: 0;
}

.fc__switch {
  display: flex;
  flex: 0 0 auto;
  gap: 4px;
  padding: 5px 8px;
  overflow-x: auto;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
}

.fc__switch button {
  flex: 1 0 auto;
  min-height: 36px;
  padding: 5px 12px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--muted);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  touch-action: manipulation;
}

.fc__switch .fc__switch--active {
  border-color: color-mix(in srgb, var(--accent), transparent 60%);
  background: color-mix(in srgb, var(--accent), transparent 88%);
  color: var(--text);
}

.fc__selection {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 6px;
  border-top: 1px solid var(--border);
  color: var(--text);
  background: var(--panel);
  font-size: 12px;
}
.fc__selection button {
  appearance: none;
  border: 1px solid var(--border);
  background: transparent;
  border-radius: 4px;
  color: var(--text);
  cursor: pointer;
  font: inherit;
  padding: 3px 6px;
}
.fc__selection button:hover,
.fc__selection button[aria-pressed="true"] {
  background: color-mix(in srgb, var(--accent) 15%, transparent);
  border-color: var(--accent);
}
.fc__current,
.fc__destination {
  white-space: nowrap;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.fc__current {
  color: var(--muted);
}
.fc__selection .fc__destination {
  color: var(--accent);
  margin-left: auto;
  max-width: 65%;
}
@container file-commander (max-width: 559px) {
  .fc__current {
    display: none;
  }
  .fc__selection {
    flex-wrap: wrap;
  }
  .fc__selection button {
    min-height: 30px;
  }
  .fc__selection .fc__destination {
    max-width: 100%;
  }
}

.fc__fkeys {
  display: grid;
  flex: 0 0 auto;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  border-top: 1px solid var(--border);
  background: var(--panel);
}

.fc__fkey {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 0;
  padding: 3px 4px;
  border: 0;
  border-left: 1px solid var(--border);
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: 11px;
  white-space: nowrap;
  cursor: pointer;
  touch-action: manipulation;
}

.fc__fkey:first-child {
  border-left: 0;
}

.fc__fkey:hover:not(:disabled) {
  background: var(--border);
}

.fc__fkey:disabled {
  opacity: 0.4;
  cursor: default;
}

.fc__fkey[aria-pressed="true"] {
  background: color-mix(in srgb, var(--accent), transparent 82%);
}

.fc__alternative {
  font-size: 10px;
  color: var(--muted);
}

@container file-commander (max-width: 979px) {
  .fc__alternative {
    display: none;
  }
}

.fc__fkey-num {
  flex: 0 0 auto;
  padding: 0 3px;
  border: 1px solid var(--border);
  border-radius: 2px;
  color: var(--muted);
  font-size: 10px;
  line-height: 14px;
}

.fc__fkey-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.fc__fkey-label--short {
  display: none;
}

@container file-commander (max-width: 759px) {
  .fc__fkey-label--long {
    display: none;
  }

  .fc__fkey-label--short {
    display: inline;
  }
}

@container file-commander (max-width: 559px) {
  .fc__fkeys {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }

  .fc__fkey:nth-child(5) {
    border-left: 0;
  }

  .fc__fkey:nth-child(n + 5) {
    border-top: 1px solid var(--border);
  }
}

@media (pointer: coarse) {
  .fc__fkey {
    min-height: 40px;
  }
}
.fc__mark-dialog {
  color: var(--text);
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 18px;
  margin: auto;
  width: min(390px, 94vw);
}
.fc__mark-dialog::backdrop {
  background: rgb(0 0 0 / 55%);
}
.fc__mark-dialog label,
.fc__mark-dialog footer {
  display: flex;
  gap: 8px;
  margin-top: 12px;
}
.fc__mark-dialog label {
  flex-direction: column;
}
.fc__mark-dialog input {
  color: var(--text);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 6px 8px;
}
.fc__mark-dialog p {
  margin: 8px 0;
}
.fc__mark-dialog footer {
  justify-content: flex-end;
}
</style>
