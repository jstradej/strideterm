<template>
  <Teleport v-if="host" :to="host">
    <div class="sidebar-notes" :class="{ 'sidebar-notes--embedded': embedded }">
      <div v-if="loadError" class="sidebar-notes__load-error">
        <span role="alert" :title="loadError">{{ loadError }}</span>
        <button type="button" @click="reload">Retry</button>
      </div>
      <div
        ref="split"
        class="sidebar-notes__split"
        :class="{ 'sidebar-notes__split--automatic': weights === null }"
        :style="splitStyle"
      >
        <template v-for="section in sections" :key="section.kind">
          <div
            v-if="section.resizeIndex > 0"
            class="sidebar-notes__divider"
            :class="{ 'sidebar-notes__divider--inactive': !dividerActive(section.resizeIndex - 1) }"
            role="separator"
            :tabindex="dividerActive(section.resizeIndex - 1) ? 0 : -1"
            :aria-label="section.dividerLabel"
            aria-orientation="horizontal"
            :aria-disabled="dividerActive(section.resizeIndex - 1) ? undefined : true"
            :aria-valuenow="dividerValue(section.resizeIndex - 1)"
            :aria-valuetext="weights === null ? 'Automatic' : undefined"
            :aria-valuemin="minimumPanelSize"
            :aria-valuemax="100 - minimumPanelSize"
            @keydown="resizeWithKeyboard($event, section.resizeIndex - 1)"
            @pointerdown="startResize($event, section.resizeIndex - 1)"
            @pointermove="moveResize($event, section.resizeIndex - 1)"
            @pointerup="endResize"
            @pointercancel="endResize"
            @lostpointercapture="endResize"
          ></div>
          <section
            class="sidebar-notes__section"
            :class="[
              'sidebar-notes__section--' + section.kind,
              {
                'sidebar-notes__section--flex': section.resizeIndex >= 0 && !isCollapsed(section.kind),
                'sidebar-notes__section--collapsed': isCollapsed(section.kind),
              },
            ]"
            :aria-label="section.label"
            :style="section.accent ? { '--notes-section-accent': section.accent } : undefined"
          >
            <header class="sidebar-notes__heading" @click="clickHeading(section.kind, $event)">
              <div class="sidebar-notes__heading-label">
                <h3 :title="section.title">{{ section.label }}</h3>
                <span v-if="section.context" class="sidebar-notes__context" :title="section.contextTitle">{{
                  section.context
                }}</span>
                <span
                  v-if="section.collection?.notes.length"
                  class="sidebar-notes__count"
                  :aria-label="
                    section.collection.notes.length === 1 ? '1 note' : section.collection.notes.length + ' notes'
                  "
                  >{{ section.collection.notes.length }}</span
                >
                <template
                  v-if="section.kind === 'tab' && tabDraft && (tabDraft.editing || tabDraft.pending) && !tabDraft.error"
                >
                  <span
                    v-if="tabDraft.pending"
                    class="sidebar-notes__tab-status"
                    role="status"
                    aria-label="Saving tab note…"
                  >
                    <span class="sidebar-notes__spinner" aria-hidden="true"></span>
                    Saving…
                  </span>
                  <span v-else-if="tabDraftDirty(tabDraft)" class="sidebar-notes__tab-status" role="status">
                    Unsaved changes
                  </span>
                  <span v-else class="sidebar-notes__tab-status sidebar-notes__status--saved" role="status">
                    ✓ Saved
                  </span>
                </template>
              </div>
              <div class="sidebar-notes__heading-actions">
                <button
                  v-if="section.kind === 'tab' && canPopout && tabNote"
                  type="button"
                  class="sidebar-notes__add sidebar-notes__popout"
                  aria-label="Open in a window"
                  title="Open in a window"
                  @click="popOutTabNote"
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path
                      d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M6.5 3.5h-3a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-3"
                    />
                  </svg>
                </button>
                <button
                  v-if="!embedded && (section.kind === 'workspace' || section.kind === 'global')"
                  type="button"
                  class="sidebar-notes__add"
                  :aria-label="section.addLabel"
                  :title="section.addTitle"
                  :disabled="!section.collection || loading"
                  @click="section.collection && createNote(section.collection)"
                >
                  <svg class="sidebar-notes__plus" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M8 3.5v9M3.5 8h9" />
                  </svg>
                </button>
                <button
                  type="button"
                  class="sidebar-notes__add sidebar-notes__collapse"
                  :aria-expanded="!isCollapsed(section.kind)"
                  :aria-label="(isCollapsed(section.kind) ? 'Show the ' : 'Collapse the ') + section.noun"
                  :title="isCollapsed(section.kind) ? 'Show the ' + section.noun : 'Collapse to the heading'"
                  @click="toggleSection(section.kind)"
                >
                  <svg class="sidebar-notes__chevron" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M6 4l4 4-4 4" />
                  </svg>
                </button>
              </div>
            </header>
            <div v-if="!isCollapsed(section.kind)" class="sidebar-notes__scroll">
              <template v-if="section.kind === 'installation'">
                <template v-for="entry in globalEntries" :key="entry.key">
                  <SidebarGlobalNoteCard
                    v-if="entry.kind === 'card'"
                    :entry="entry"
                    :can-popout="canPopout"
                    :view="cardView"
                    @pop-out-card="popOutCard"
                    @load-card="loadCard"
                    @edit-card="editCard"
                    @escape-card="escapeCard"
                    @leave-card="leaveCard"
                    @start-editor-resize="startEditorResize"
                    @move-editor-resize="moveEditorResize"
                    @end-editor-resize="endEditorResize"
                    @set-editor-height="setEditorHeight"
                    @resize-editor-with-keyboard="resizeEditorWithKeyboard"
                    @open-card="openCard"
                    @retry-card="retryCard"
                    @review-latest-card="reviewLatestCard"
                    @resolve-card="resolveCard"
                    @mutate-card="mutateCard"
                  />
                  <p v-else-if="entry.kind === 'status'" class="sidebar-notes__hint sidebar-notes__host-status">
                    {{ entry.text }}
                    <button type="button" class="sidebar-notes__link" @click="openProfiles">Open Profiles</button>
                  </p>
                  <p v-else class="sidebar-notes__hint sidebar-notes__host-status">{{ entry.text }}</p>
                </template>
              </template>
              <div
                v-else-if="section.kind === 'tab' && tabNote"
                class="sidebar-notes__tab-note"
                :class="{ 'sidebar-notes__tab-note--editing': tabDraft?.editing }"
                @focusout="leaveTabNote"
              >
                <textarea
                  v-if="tabDraft?.editing"
                  data-tab-note-editor
                  :aria-label="'Note for tab ' + tabNote.title"
                  :value="tabDraft.text"
                  :maxlength="SIDEBAR_NOTE_MAX_LENGTH"
                  placeholder="What to remember about this tab…"
                  :style="editorStyle('tab')"
                  @input="editTabNote(($event.target as HTMLTextAreaElement).value)"
                  @keydown.esc="escapeTabNote"
                />
                <div
                  v-if="tabDraft?.editing"
                  class="sidebar-notes__grip"
                  role="separator"
                  tabindex="0"
                  aria-orientation="horizontal"
                  aria-label="Resize tab note editor"
                  :aria-valuenow="editorHeight('tab') ?? undefined"
                  :aria-valuetext="editorHeight('tab') === null ? 'Automatic' : undefined"
                  title="Drag to resize, double-click to reset"
                  @mousedown.prevent
                  @pointerdown="startEditorResize"
                  @pointermove="moveEditorResize('tab', $event)"
                  @pointerup="endEditorResize('tab', $event)"
                  @pointercancel="endEditorResize('tab', $event)"
                  @lostpointercapture="endEditorResize('tab', $event)"
                  @dblclick="setEditorHeight('tab', null, true)"
                  @keydown="resizeEditorWithKeyboard('tab', $event)"
                ></div>
                <button
                  v-else
                  type="button"
                  class="sidebar-notes__tab-body"
                  :class="{ 'sidebar-notes__tab-body--empty': !tabNoteText }"
                  :title="
                    'Edit the note for the tab “' + tabNote.title + '” — only this tab has it. Esc closes the editor.'
                  "
                  @click="openTabNote"
                >
                  <span class="sidebar-notes__tab-text">{{ tabNoteText || "Add a note for this tab…" }}</span>
                </button>
                <div v-if="tabDraft?.error" class="sidebar-notes__problem" role="alert">
                  <span class="sidebar-notes__error">{{ tabDraft.error }}</span>
                  <div class="sidebar-notes__problem-actions">
                    <button type="button" @click="tabDraft && saveTabDraft(tabDraft)">Retry</button>
                  </div>
                </div>
              </div>
              <p v-else-if="section.kind === 'tab'" class="sidebar-notes__hint">{{ section.emptyText }}</p>
              <div v-if="section.collection">
                <p v-if="loading && !section.collection.notes.length" class="sidebar-notes__hint">Loading…</p>
                <button
                  v-else-if="!loadError && !section.collection.notes.length"
                  type="button"
                  class="sidebar-notes__empty"
                  :title="section.addTitle"
                  @click="createNote(section.collection)"
                >
                  {{ section.emptyText }} <span>Add a note</span>
                </button>
                <SidebarNoteItem
                  v-for="note in section.collection.notes"
                  :key="note.id"
                  :note="note"
                  :section="section as SidebarNoteSection"
                  :can-popout="canPopout"
                  :view="noteView"
                  @pop-out-note="popOutNote"
                  @confirm-delete-note="confirmDeleteNote"
                  @toggle-editor="toggleEditor"
                  @edit-note="editNote"
                  @flush-save="flushSave"
                  @close-editor="closeEditor"
                  @start-editor-resize="startEditorResize"
                  @move-editor-resize="moveEditorResize"
                  @end-editor-resize="endEditorResize"
                  @set-editor-height="setEditorHeight"
                  @resize-editor-with-keyboard="resizeEditorWithKeyboard"
                  @retry="retry"
                  @review-latest="reviewLatest"
                  @resolve-draft="resolveDraft"
                  @undo="undo"
                  @discard-empty="discardEmpty"
                  @set-note-color="setNoteColor"
                />
              </div>
              <p v-else-if="section.kind === 'workspace'" class="sidebar-notes__hint">
                Select a workspace to write workspace notes.
              </p>
            </div>
          </section>
        </template>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import type { PeerAttachedHost, PeerHostState } from "../../../electron/shared/peers.js";
import { SIDEBAR_NOTE_MAX_LENGTH } from "../../../electron/shared/sidebar-notes.js";
import type {
  InstallationNote,
  NotePopoutTarget,
  SaveInstallationNote,
  SidebarNote,
  UndoInstallationNote,
} from "../../../electron/shared/sidebar-notes.js";
import { formatRelativeAge } from "../../app/relative-age.js";
import type { getWorkspacePanelByViewId } from "../../app/selectors.js";
import { userFacingMessage } from "../../lib/error-message.js";
import { rlog } from "../../lib/renderer-log.js";
import { isPeerWindow } from "../../window-backend.js";
import { apiKey } from "../../types/keys.js";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { isUnsupportedPeerFeature, usePeersStore } from "../../stores/peers.js";
import type {
  Collection,
  Draft,
  EditorKind,
  GlobalCard,
  Mutation,
  PanelWeights,
  SectionKind,
  SidebarNoteSection,
  TabDraft,
} from "./sidebar-notes-types.js";
import SidebarGlobalNoteCard from "./SidebarGlobalNoteCard.vue";
import SidebarNoteItem from "./SidebarNoteItem.vue";
import { useSidebarNoteLayout } from "./useSidebarNoteLayout.js";
import { useSidebarNoteMutations } from "./useSidebarNoteMutations.js";

const props = withDefaults(
  defineProps<{ host: HTMLElement | null; profileId: string; workspaceId?: string | null; embedded?: boolean }>(),
  { embedded: false },
);
const emit = defineEmits<{ "all-collapsed": [value: boolean] }>();
const appStore = useAppStore();
const injectedApi = inject(apiKey);
const getApi = () => injectedApi ?? appStore.getApi();
const split = ref<HTMLElement | null>(null);
const SECTION_KINDS: readonly SectionKind[] = ["tab", "workspace", "global", "installation"];
const COLLAPSED_SECTIONS_KEY = "strideterm.sidebarNotes.collapsedSections";
const LEGACY_INSTALLATION_COLLAPSED_KEY = "strideterm.sidebarNotes.installationCollapsed";
const weights = ref<PanelWeights | null>(null);
const minimumPanelSize = ref(20);
const loading = ref(false);
const loadError = ref("");

const SAVE_DELAY_MS = 1000;

const canPopout = !getApi()?.isRemote && !isPeerWindow() && typeof getApi()?.openNotePopout === "function";

async function openPopout(target: NotePopoutTarget) {
  try {
    await getApi()?.openNotePopout?.(target);
  } catch (error) {
    useNotificationStore().showError("Couldn't open the note in a window", error);
  }
}

const collections = reactive(new Map<string, Collection>());
const shared = { disposed: false, dragPointer: null as number | null };

function collectionFor(profileId: string, workspaceId: string | null): Collection {
  const key = JSON.stringify([profileId, workspaceId]);
  let collection = collections.get(key);
  if (!collection) {
    collection = reactive({ scope: { profileId, workspaceId }, notes: [] as Draft[] });
    collections.set(key, collection);
  }
  return collection;
}

const OPEN_NOTES_KEY = "strideterm.sidebarNotes.open";
const OPEN_NOTES_LIMIT = 200;

function readOpenNotes(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(OPEN_NOTES_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((key) => typeof key === "string").slice(-OPEN_NOTES_LIMIT) : [];
  } catch {
    return [];
  }
}

const openNotes = reactive(new Set<string>(readOpenNotes()));
const openKey = (collection: Collection, note: Draft) =>
  JSON.stringify([collection.scope.profileId, collection.scope.workspaceId, note.id]);
const isOpen = (collection: Collection, note: Draft) => openNotes.has(openKey(collection, note));

function setOpen(collection: Collection, note: Draft, open: boolean) {
  const key = openKey(collection, note);
  openNotes.delete(key);
  if (open) openNotes.add(key);
  while (openNotes.size > OPEN_NOTES_LIMIT) openNotes.delete(openNotes.values().next().value as string);
  try {
    localStorage.setItem(OPEN_NOTES_KEY, JSON.stringify([...openNotes]));
  } catch {
    // Remembering which notes are open is a convenience; the panel works without it.
  }
}

const now = ref(Date.now());
let clock: ReturnType<typeof setInterval> | undefined;
watch(
  () => props.host,
  (host) => {
    clearInterval(clock);
    clock = undefined;
    if (!host) return;
    now.value = Date.now();
    clock = setInterval(() => (now.value = Date.now()), 30_000);
  },
  { immediate: true },
);

const ageOf = (note: Draft) => formatRelativeAge(note.updatedAt, now.value);
const editedTitle = (note: Draft) => `Last edited ${new Date(note.updatedAt ?? "").toLocaleString()}`;

const workspace = computed(() => (props.workspaceId ? collectionFor(props.profileId, props.workspaceId) : null));
const global = computed(() => collectionFor(props.profileId, null));
const currentWorkspace = computed(() =>
  appStore.payload?.appState?.workspaces?.find(
    (candidate) => candidate.id === props.workspaceId && (candidate.profileId || "default") === props.profileId,
  ),
);
const profileName = computed(() => {
  const profiles = appStore.payload?.appState?.profiles ?? [];
  if (profiles.length < 2) return "";
  return profiles.find((profile) => profile.id === props.profileId)?.name ?? "";
});
const allSections = computed(() => {
  const name = currentWorkspace.value?.name ?? "";
  const profile = profileName.value;
  const inProfile = profile ? `in the ${profile} profile` : "in this profile";
  const workspaceLabel = name ? `“${name}”` : "the selected workspace";
  const tab = tabNote.value;
  const accent = currentWorkspace.value?.color || "var(--accent, var(--text))";
  return [
    ...(props.workspaceId
      ? [
          {
            kind: "tab" as const,
            label: "Tab",
            noun: "tab note",
            resizeIndex: -1,
            dividerLabel: "",
            title:
              "A note for the active tab only. It is saved with the workspace and the tab shows a note marker while it has one.",
            context: tab?.title ?? "",
            contextTitle: tab?.title ?? "",
            accent,
            addLabel: "",
            addTitle: "",
            emptyText: `Select a tab of ${name || "this workspace"} to see or add its note.`,
            placeholder: "",
            collection: null,
          },
        ]
      : []),
    {
      kind: "workspace" as const,
      label: "Workspace",
      noun: "workspace notes",
      resizeIndex: 0,
      dividerLabel: "",
      title: `Notes that belong to ${workspaceLabel} only. They are shown while it is selected and stay with it whichever tab is open.`,
      context: name,
      contextTitle: `Only for the workspace ${workspaceLabel}`,
      accent,
      addLabel: name ? `New note for ${name}` : "New workspace note",
      addTitle: `New note for ${workspaceLabel} only. For a note you want in every workspace, use Profile below.`,
      emptyText: `No notes for ${name || "this workspace"} yet.`,
      placeholder: `Note for ${name || "this workspace"}… The first line is its title.`,
      collection: workspace.value,
    },
    {
      kind: "global" as const,
      label: "Profile",
      noun: "profile notes",
      resizeIndex: 1,
      dividerLabel: "Resize workspace and profile notes",
      title: `Notes shared by every workspace ${inProfile}, shown whichever workspace is selected. Other profiles keep their own.`,
      context: profile,
      contextTitle: `Shared by all workspaces ${inProfile}`,
      accent: "",
      addLabel: "New note for all workspaces",
      addTitle: `New note shared by every workspace ${inProfile}.`,
      emptyText: "No notes shared by all workspaces yet.",
      placeholder: `Note shared by all workspaces${profile ? " in " + profile : ""}… The first line is its title.`,
      collection: global.value,
    },
    {
      kind: "installation" as const,
      label: "Global",
      noun: "global note",
      resizeIndex: 2,
      dividerLabel: "Resize profile and global notes",
      title:
        "One note per computer, shared by all its profiles and workspaces, and readable and editable by its phones, browser sessions and attached desktops. The desktops attached to this one show their own below.",
      context: "",
      contextTitle: "",
      accent: "",
      addLabel: "",
      addTitle: "",
      emptyText: "",
      placeholder: "",
      collection: null,
    },
  ];
});

const sections = computed(() => {
  if (!props.embedded) return allSections.value;
  const hasContent = (section: (typeof allSections.value)[number]) => {
    if (section.kind === "installation") return true;
    if (section.kind === "tab") return !!tabNote.value?.notes.trim() || !!tabDraft.value?.editing;
    return !!section.collection?.notes.length;
  };
  return allSections.value.filter(hasContent).map((section) => ({ ...section, resizeIndex: -1 }));
});

const tabNote = computed(() => {
  const id = appStore.activeViewId;
  if (!props.workspaceId || !id?.startsWith(props.workspaceId + ":")) return null;
  const target = appStore.getPanelByViewId(id) as ReturnType<typeof getWorkspacePanelByViewId>;
  if (target?.workspace.id !== props.workspaceId || (target.workspace.profileId || "default") !== props.profileId) {
    return null;
  }
  return { id, title: target.panel.title || "Active tab", notes: (target.panel.notes as string | undefined) || "" };
});

const tabDraft = ref<TabDraft | null>(null);
let tabSaveTimer: ReturnType<typeof setTimeout> | undefined;

const tabNoteText = computed(() => {
  const draft = tabDraft.value;
  if (draft && draft.viewId === tabNote.value?.id && (draft.pending || draft.error)) return draft.text.trim();
  return tabNote.value?.notes.trim() ?? "";
});

function storedTabNote(viewId: string) {
  const target = appStore.getPanelByViewId(viewId) as ReturnType<typeof getWorkspacePanelByViewId>;
  return ((target?.panel.notes as string | undefined) || "").trim();
}

const tabDraftDirty = (draft: TabDraft) => draft.text.trim() !== storedTabNote(draft.viewId);

function settleTabDraft(draft: TabDraft) {
  if (tabDraft.value === draft && !draft.editing && !draft.pending && !draft.error) tabDraft.value = null;
}

function openTabNote() {
  const note = tabNote.value;
  if (!note) return;
  if (tabDraft.value?.viewId === note.id) tabDraft.value.editing = true;
  else {
    tabDraft.value = reactive({
      viewId: note.id,
      text: note.notes,
      editing: true,
      pending: false,
      error: "",
    });
  }
  void nextTick(() => split.value?.querySelector<HTMLTextAreaElement>("[data-tab-note-editor]")?.focus());
}

function editTabNote(text: string) {
  const draft = tabDraft.value;
  if (!draft) return;
  draft.text = text;
  draft.error = "";
  clearTimeout(tabSaveTimer);
  tabSaveTimer = setTimeout(() => void saveTabDraft(draft), SAVE_DELAY_MS);
}

async function saveTabDraft(draft: TabDraft) {
  clearTimeout(tabSaveTimer);
  if (draft.pending) return;
  const text = draft.text;
  if (text.trim() === storedTabNote(draft.viewId)) {
    draft.error = "";
    settleTabDraft(draft);
    return;
  }
  draft.pending = true;
  draft.error = "";
  try {
    await appStore.saveTabNote(draft.viewId, text);
  } catch (error) {
    draft.error = userFacingMessage(error, "Couldn't save the tab note.");
    if (tabDraft.value !== draft || shared.disposed || isCollapsed("tab"))
      useNotificationStore().showError("Tab note not saved", error);
  } finally {
    draft.pending = false;
    if (draft.error || draft.text.trim() === text.trim()) settleTabDraft(draft);
    else if (draft.editing && tabDraft.value === draft)
      tabSaveTimer = setTimeout(() => void saveTabDraft(draft), SAVE_DELAY_MS);
    else void saveTabDraft(draft);
  }
}

function closeTabNote() {
  const draft = tabDraft.value;
  if (!draft) return;
  draft.editing = false;
  void saveTabDraft(draft);
}

function leaveTabNote(event: FocusEvent) {
  const card = event.currentTarget as HTMLElement;
  if (event.relatedTarget instanceof Node && card.contains(event.relatedTarget)) return;
  if (!document.hasFocus()) return;
  // Opening the editor replaces the focused button, and Chromium reports removing a focused element as a focusout.
  if ((event.target as Element).classList.contains("sidebar-notes__tab-body")) return;
  if (tabDraft.value?.editing) closeTabNote();
}

const EDITOR_HEIGHT_KEY = "strideterm.sidebarNotes.editorHeight.";
const EDITOR_MIN_HEIGHT = 60;
const EDITOR_MAX_HEIGHT = 2000;

function readEditorHeight(kind: EditorKind): number | null {
  try {
    const stored = Number(localStorage.getItem(EDITOR_HEIGHT_KEY + kind));
    return Number.isFinite(stored) && stored >= EDITOR_MIN_HEIGHT ? Math.min(stored, EDITOR_MAX_HEIGHT) : null;
  } catch {
    return null;
  }
}

const editorHeights = reactive(
  new Map<EditorKind, number | null>([
    ["tab", readEditorHeight("tab")],
    ["note", readEditorHeight("note")],
    ["installation", readEditorHeight("installation")],
  ]),
);
const editorHeight = (kind: EditorKind) => editorHeights.get(kind) ?? null;
const editorStyle = (kind: EditorKind) => {
  const height = editorHeight(kind);
  return height === null ? undefined : { height: `${height}px`, maxHeight: "none" };
};

function setEditorHeight(kind: EditorKind, height: number | null, persist = false) {
  const value = height === null ? null : Math.round(Math.max(EDITOR_MIN_HEIGHT, Math.min(EDITOR_MAX_HEIGHT, height)));
  editorHeights.set(kind, value);
  if (!persist) return;
  try {
    if (value === null) localStorage.removeItem(EDITOR_HEIGHT_KEY + kind);
    else localStorage.setItem(EDITOR_HEIGHT_KEY + kind, String(value));
  } catch {
    // Remembering the size is a convenience; the editor works without it.
  }
}

let editorDrag: { pointerId: number; startY: number; startHeight: number } | null = null;

function startEditorResize(event: PointerEvent) {
  const grip = event.currentTarget as HTMLElement;
  const editor = grip.previousElementSibling as HTMLElement | null;
  if (event.button !== 0 || editorDrag || !editor) return;
  editorDrag = { pointerId: event.pointerId, startY: event.clientY, startHeight: editor.offsetHeight };
  grip.setPointerCapture?.(event.pointerId);
  event.preventDefault();
}

function moveEditorResize(kind: EditorKind, event: PointerEvent) {
  if (editorDrag?.pointerId !== event.pointerId) return;
  setEditorHeight(kind, editorDrag.startHeight + event.clientY - editorDrag.startY);
}

function endEditorResize(kind: EditorKind, event: PointerEvent) {
  if (editorDrag?.pointerId !== event.pointerId) return;
  editorDrag = null;
  setEditorHeight(kind, editorHeight(kind), true);
}

function resizeEditorWithKeyboard(kind: EditorKind, event: KeyboardEvent) {
  const editor = (event.currentTarget as HTMLElement).previousElementSibling as HTMLElement | null;
  const current = editorHeight(kind) ?? editor?.offsetHeight ?? EDITOR_MIN_HEIGHT;
  if (event.key === "ArrowUp") setEditorHeight(kind, current - 20, true);
  else if (event.key === "ArrowDown") setEditorHeight(kind, current + 20, true);
  else if (event.key === "Home") setEditorHeight(kind, null, true);
  else return;
  event.preventDefault();
}

function escapeTabNote(event: KeyboardEvent) {
  event.stopPropagation();
  closeTabNote();
  void nextTick(() => split.value?.querySelector<HTMLElement>(".sidebar-notes__tab-body")?.focus());
}

watch(
  () => tabNote.value?.id,
  () => {
    const draft = tabDraft.value;
    if (!draft || draft.viewId === tabNote.value?.id) return;
    tabDraft.value = null;
    draft.editing = false;
    void saveTabDraft(draft);
  },
);

const {
  COLOR_OPTIONS,
  saveTimers,
  makeDraft,
  noteStatus,
  updateStored,
  reload,
  titleOf,
  previewOf,
  closeEditor,
  createNote,
  discardEmpty,
  confirmDeleteNote,
  setNoteColor,
  toggleEditor,
  editNote,
  clearSaveTimer,
  shouldSave,
  flushSave,
  flushVisibleNotes,
  onVisibilityChange,
  undo,
  retry,
  reviewLatest,
  resolveDraft,
} = useSidebarNoteMutations({
  props,
  shared,
  appStore,
  getApi,
  split,
  workspace,
  global,
  tabDraft,
  loading,
  loadError,
  saveDelayMs: SAVE_DELAY_MS,
  isOpen,
  setOpen,
  isCollapsed: (kind) => isCollapsed(kind),
  toggleSection,
  saveTabDraft,
  flushCards,
});

watch(
  () => ({ host: props.host, profileId: props.profileId, workspaceId: props.workspaceId }),
  (_, previous) => {
    shared.dragPointer = null;
    if (previous?.host) {
      const previousGlobal = collectionFor(previous.profileId, null);
      const previousWorkspace = previous.workspaceId ? collectionFor(previous.profileId, previous.workspaceId) : null;
      for (const collection of [previousGlobal, previousWorkspace]) {
        if (collection) for (const note of collection.notes) flushSave(collection, note);
      }
    }
    void reload();
  },
  { immediate: true },
);

watch(
  [() => props.profileId, () => appStore.payload?.sidebarNotesRevisions?.[props.profileId] ?? 0],
  ([profileId, revision], [previousProfileId, previousRevision]) => {
    if (profileId === previousProfileId && revision !== previousRevision && props.host) void reload();
  },
);

const LOCAL_CARD = "local";
const globalCards = reactive(new Map<string, GlobalCard>());
const hostNotesAvailable =
  !getApi()?.isRemote &&
  !isPeerWindow() &&
  typeof getApi()?.getPeerGlobalNote === "function" &&
  typeof getApi()?.savePeerGlobalNote === "function" &&
  typeof getApi()?.undoPeerGlobalNote === "function";
const peersStore = hostNotesAvailable ? usePeersStore() : null;
const hostState = ref<PeerHostState | null>(null);

function cardFor(key: string, hostId: string | null): GlobalCard {
  let card = globalCards.get(key);
  if (!card) {
    card = reactive({
      key,
      hostId,
      online: false,
      current: null,
      editing: false,
      loadError: "",
      unsupported: "",
      loadGeneration: 0,
      mutations: 0,
    });
    globalCards.set(key, card);
  }
  return card;
}

const localCard = cardFor(LOCAL_CARD, null);

function readCollapsedSections(): SectionKind[] {
  const kinds: SectionKind[] = [];
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(COLLAPSED_SECTIONS_KEY) ?? "[]");
    if (Array.isArray(stored)) kinds.push(...SECTION_KINDS.filter((kind) => stored.includes(kind)));
  } catch {
    // An unreadable value counts as nothing collapsed.
  }
  try {
    if (localStorage.getItem(LEGACY_INSTALLATION_COLLAPSED_KEY) === "1") {
      if (!kinds.includes("installation")) kinds.push("installation");
      localStorage.setItem(COLLAPSED_SECTIONS_KEY, JSON.stringify(kinds));
    }
    localStorage.removeItem(LEGACY_INSTALLATION_COLLAPSED_KEY);
  } catch {
    // The old key is read again next time; the panel works without storage.
  }
  return kinds;
}

const collapsedSections = reactive(new Set<SectionKind>(readCollapsedSections()));
const isCollapsed = (kind: SectionKind) => collapsedSections.has(kind);

// Lets the alerts view drop its fixed notes height once nothing is open, so the section falls to the bottom.
watch(
  () => props.embedded && sections.value.every((section) => isCollapsed(section.kind)),
  (value) => emit("all-collapsed", value),
  { immediate: true },
);

function popOutNote(collection: Collection, note: Draft) {
  flushSave(collection, note);
  void openPopout({
    kind: "note",
    profileId: collection.scope.profileId,
    workspaceId: collection.scope.workspaceId,
    noteId: note.id,
  });
}

function popOutCard(card: GlobalCard) {
  flushCard(card);
  void openPopout(card.hostId ? { kind: "host", hostId: card.hostId } : { kind: "installation" });
}

function popOutTabNote() {
  const note = tabNote.value;
  if (!note) return;
  if (tabDraft.value) void saveTabDraft(tabDraft.value);
  void openPopout({ kind: "tab", profileId: props.profileId, viewId: note.id });
}

function closeSection(kind: SectionKind) {
  if (kind === "tab") closeTabNote();
  else if (kind === "installation") {
    flushCards();
    for (const card of globalCards.values()) card.editing = false;
  } else {
    const collection = kind === "workspace" ? workspace.value : global.value;
    if (collection) for (const note of collection.notes) flushSave(collection, note);
  }
}

// The chevron stays the keyboard and screen-reader control; the rest of the heading is a larger mouse target.
function clickHeading(kind: SectionKind, event: MouseEvent) {
  if ((event.target as Element | null)?.closest("button, a, input, textarea, select")) return;
  toggleSection(kind);
}

function toggleSection(kind: SectionKind) {
  if (collapsedSections.has(kind)) {
    collapsedSections.delete(kind);
    if (kind === "installation") loadHostCards();
  } else {
    collapsedSections.add(kind);
    closeSection(kind);
  }
  try {
    if (collapsedSections.size) localStorage.setItem(COLLAPSED_SECTIONS_KEY, JSON.stringify([...collapsedSections]));
    else localStorage.removeItem(COLLAPSED_SECTIONS_KEY);
  } catch {
    // Remembering the fold is a convenience; the panel works without it.
  }
}

function cardCalls(card: GlobalCard) {
  const api = getApi();
  const hostId = card.hostId;
  if (hostId) {
    const get = api?.getPeerGlobalNote;
    const save = api?.savePeerGlobalNote;
    const undo = api?.undoPeerGlobalNote;
    if (!get || !save || !undo) throw new Error("Notes are unavailable.");
    return {
      get: () => get(hostId),
      save: (input: SaveInstallationNote) => save(hostId, input),
      undo: (input: UndoInstallationNote) => undo(hostId, input),
    };
  }
  const get = api?.getInstallationNote;
  const save = api?.saveInstallationNote;
  const undo = api?.undoInstallationNote;
  if (!get || !save || !undo) throw new Error("Notes are unavailable.");
  return { get, save, undo };
}

function cardOrigin(card: GlobalCard) {
  if (card.hostId) return hostById(card.hostId)?.label || "Another computer";
  const name = card.current?.name ?? "";
  if (getApi()?.isRemote || isPeerWindow()) return name || "This installation";
  return name ? `This computer (${name})` : "This computer";
}

function mergeCard(card: GlobalCard, { note, installationName }: InstallationNote) {
  const current = card.current;
  if (!current) {
    card.current = { draft: makeDraft(note), name: installationName };
    return;
  }
  current.name = installationName;
  const draft = current.draft;
  if (!draft.pending && !draft.failed && draft.text === draft.storedText) {
    updateStored(draft, note);
    draft.text = note.text;
  }
}

async function loadCard(card: GlobalCard) {
  const generation = ++card.loadGeneration;
  const startedAfterMutation = card.mutations;
  try {
    const result = await cardCalls(card).get();
    if (generation !== card.loadGeneration || shared.disposed) return;
    if (startedAfterMutation !== card.mutations) {
      void loadCard(card);
      return;
    }
    card.loadError = "";
    card.unsupported = "";
    mergeCard(card, result);
  } catch (error) {
    if (generation === card.loadGeneration && !shared.disposed) {
      if (isUnsupportedPeerFeature(error)) {
        card.loadError = "";
        card.unsupported = userFacingMessage(error);
      } else {
        card.loadError = userFacingMessage(error, "Couldn't load the global note.");
      }
    }
  }
}

function loadHostCards() {
  if (!props.host) return;
  for (const card of globalCards.values()) if (card.hostId && card.online) void loadCard(card);
}

const hostById = (hostId: string) => peersStore?.hosts.find((host) => host.id === hostId);

watch(
  () => props.host,
  (host) => {
    if (!host) return;
    void loadCard(localCard);
    loadHostCards();
  },
  { immediate: true },
);

watch(
  () => appStore.payload?.installationNoteRevision ?? 0,
  (revision, previous) => {
    if (revision !== previous && props.host) void loadCard(localCard);
  },
);

watch(
  () => peersStore?.hosts ?? [],
  (hosts) => {
    const listed = new Set(hosts.map((host) => host.id));
    for (const host of hosts) {
      const card = cardFor(host.id, host.id);
      const online = host.state === "online";
      const cameOnline = online && !card.online;
      card.online = online;
      if (cameOnline && props.host) void loadCard(card);
    }
    for (const [key, card] of [...globalCards]) {
      if (!card.hostId || listed.has(key)) continue;
      if (card.current) clearSaveTimer(card.current.draft);
      globalCards.delete(key);
    }
  },
  { immediate: true },
);

const hostStatusText = (host: PeerAttachedHost) => {
  switch (host.state) {
    case "offline":
      return `${host.label} is offline.`;
    case "not-paired":
      return `${host.label} no longer pairs with this desktop.`;
    case "version-mismatch":
      return `${host.label} runs a different version of strIDEterm.`;
    case "wrong-host":
      return `Another strIDEterm answers at the address of ${host.label}.`;
    default:
      return `Checking ${host.label}…`;
  }
};

const unseenDevices = computed(() => {
  const attached = new Set((peersStore?.hosts ?? []).map((host) => host.id));
  return [...(hostState.value?.devices ?? [])]
    .filter((device) => !attached.has(device.id))
    .sort((a, b) => a.name.localeCompare(b.name));
});

type GlobalEntry =
  { kind: "card"; key: string; card: GlobalCard } | { kind: "status" | "device"; key: string; text: string };

const globalEntries = computed<GlobalEntry[]>(() => {
  const hosts = [...(peersStore?.hosts ?? [])].sort((a, b) => a.label.localeCompare(b.label));
  return [
    { kind: "card", key: LOCAL_CARD, card: localCard },
    ...hosts.map((host): GlobalEntry => {
      const card = globalCards.get(host.id);
      return host.state === "online" && card
        ? { kind: "card", key: host.id, card }
        : { kind: "status", key: host.id, text: hostStatusText(host) };
    }),
    ...unseenDevices.value.map((device): GlobalEntry => ({
      kind: "device",
      key: "device:" + device.id,
      text: `${device.name} is connected to this computer. You will see its note here once you connect to it from here too.`,
    })),
  ];
});

async function loadHostState() {
  const load = getApi()?.getPeerHostState;
  if (!hostNotesAvailable || !load) return;
  try {
    hostState.value = await load();
  } catch (error) {
    rlog("warn", "paired desktops could not be loaded for the notes panel", { err: userFacingMessage(error) });
  }
}

function openProfiles() {
  appStore.openProfilesDialog();
}

function openCard(card: GlobalCard, event: Event) {
  card.editing = true;
  const element = (event.currentTarget as HTMLElement).closest<HTMLElement>(".sidebar-notes__installation");
  void nextTick(() => element?.querySelector<HTMLTextAreaElement>("[data-installation-editor]")?.focus());
}

function flushCard(card: GlobalCard) {
  const draft = card.current?.draft;
  if (!draft) return;
  clearSaveTimer(draft);
  if (shouldSave(draft)) void mutateCard(card, "save");
}

function flushCards() {
  for (const card of globalCards.values()) flushCard(card);
}

function scheduleCardSave(card: GlobalCard) {
  const draft = card.current?.draft;
  if (!draft) return;
  clearSaveTimer(draft);
  if (!shouldSave(draft)) return;
  saveTimers.set(
    draft,
    setTimeout(() => {
      saveTimers.delete(draft);
      void mutateCard(card, "save");
    }, SAVE_DELAY_MS),
  );
}

function editCard(card: GlobalCard, text: string) {
  const draft = card.current?.draft;
  if (!draft) return;
  draft.text = text;
  if (draft.failed === "undo") draft.failed = null;
  scheduleCardSave(card);
}

function closeCard(card: GlobalCard) {
  flushCard(card);
  card.editing = false;
}

function escapeCard(card: GlobalCard, event: KeyboardEvent) {
  event.stopPropagation();
  closeCard(card);
  const element = (event.currentTarget as HTMLElement).closest<HTMLElement>(".sidebar-notes__installation");
  void nextTick(() => element?.querySelector<HTMLElement>(".sidebar-notes__tab-body")?.focus());
}

function leaveCard(card: GlobalCard, event: FocusEvent) {
  const element = event.currentTarget as HTMLElement;
  if (event.relatedTarget instanceof Node && element.contains(event.relatedTarget)) return;
  if (!document.hasFocus()) return;
  if ((event.target as Element).classList.contains("sidebar-notes__tab-body")) return;
  if (card.editing) closeCard(card);
}

async function mutateCard(card: GlobalCard, action: Mutation) {
  const current = card.current;
  if (!current || current.draft.pending) return;
  const note = current.draft;
  const text = note.text;
  const expectedRevision = note.revision;
  note.pending = action;
  note.failed = null;
  note.latest = null;
  card.mutations++;
  try {
    const calls = cardCalls(card);
    const stored =
      action === "save" ? await calls.save({ text, expectedRevision }) : await calls.undo({ expectedRevision });
    if (shared.disposed) return;
    updateStored(note, stored.note);
    current.name = stored.installationName;
    if (note.text === text) note.text = stored.note.text;
  } catch (error) {
    if (shared.disposed) return;
    note.failed = action;
    note.error = userFacingMessage(error, action === "save" ? "Couldn't save note." : "Couldn't undo save.");
    if (isCollapsed("installation"))
      useNotificationStore().showError(action === "save" ? "Global note not saved" : "Global note not restored", error);
  } finally {
    card.mutations++;
    note.pending = null;
    if (!shared.disposed) scheduleCardSave(card);
  }
}

const {
  retryCard,
  reviewLatestCard,
  resolveCard,
  dividerActive,
  dividerValue,
  splitStyle,
  startResize,
  moveResize,
  endResize,
  resizeWithKeyboard,
} = useSidebarNoteLayout({
  props,
  shared,
  split,
  weights,
  minimumPanelSize,
  sections,
  collapsedSections,
  cardCalls,
  mutateCard,
  flushCard,
  updateStored,
});

let releasePeers: (() => void) | null = null;
let offHostNoteChanged: (() => void) | null = null;
let offPeersUpdated: (() => void) | null = null;

// The panel is mounted in every window from the start; paired desktops are only worth asking about once
// the Notes tab is showing with the Global section open.
function startPeerWork() {
  if (!peersStore || releasePeers) return;
  releasePeers = peersStore.watch();
  void peersStore.open();
  void loadHostState();
  offPeersUpdated = getApi()?.onPeersUpdated?.(() => void loadHostState()) ?? null;
  offHostNoteChanged =
    getApi()?.onPeerHostNoteChanged?.((event) => {
      const card = globalCards.get(event.hostId);
      if (card?.online && props.host) void loadCard(card);
    }) ?? null;
}

watch(
  () => !!props.host && !collapsedSections.has("installation"),
  (shown) => {
    if (shown) startPeerWork();
  },
  { immediate: true },
);

onMounted(() => {
  window.addEventListener("blur", flushVisibleNotes);
  document.addEventListener("visibilitychange", onVisibilityChange);
});

onBeforeUnmount(() => {
  flushVisibleNotes();
  shared.disposed = true;
  window.removeEventListener("blur", flushVisibleNotes);
  document.removeEventListener("visibilitychange", onVisibilityChange);
  releasePeers?.();
  offPeersUpdated?.();
  offHostNoteChanged?.();
  for (const timer of saveTimers.values()) clearTimeout(timer);
  clearTimeout(tabSaveTimer);
  clearInterval(clock);
});

const cardView = { cardOrigin, ageOf, editedTitle, noteStatus, editorStyle, editorHeight };
const noteView = {
  isOpen,
  titleOf,
  previewOf,
  ageOf,
  editedTitle,
  noteStatus,
  editorStyle,
  editorHeight,
  COLOR_OPTIONS,
};
</script>

<style scoped src="./sidebar-notes-panel.css"></style>

<style scoped>
.sidebar-notes {
  --notes-editor-max: min(300px, 45vh);
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.sidebar-notes--embedded {
  height: auto;
}
.sidebar-notes--embedded .sidebar-notes__split {
  flex: none;
}
.sidebar-notes__split {
  --notes-pane-minimum: min(44px, 20%);
  position: relative;
  display: grid;
  flex: 1;
  align-content: start;
  min-height: 0;
}
.sidebar-notes__section {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
}
.sidebar-notes__section {
  --notes-section-accent: var(--muted);
}
.sidebar-notes__section--tab {
  border-bottom: 1px solid var(--border);
}
.sidebar-notes__section--collapsed .sidebar-notes__heading {
  margin-bottom: 0;
}
.sidebar-notes__heading-actions {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 2px;
}
.sidebar-notes__section--tab .sidebar-notes__tab-note {
  padding-top: 6px;
}
.sidebar-notes__heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
  padding: 6px 8px 6px 11px;
  border-bottom: 1px solid var(--border);
  border-left: 3px solid var(--notes-section-accent);
  background: rgba(var(--tint), 0.06);
  cursor: pointer;
  user-select: none;
}
.sidebar-notes__heading h3 {
  flex: 0 0 auto;
  margin: 0;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}
.sidebar-notes__heading-label {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.sidebar-notes__context {
  min-width: 0;
  overflow: hidden;
  font-size: 12px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sidebar-notes__count {
  flex: 0 0 auto;
  min-width: 16px;
  padding: 0 5px;
  border-radius: 8px;
  background: rgba(var(--tint), 0.1);
  color: var(--muted);
  font-size: 10px;
  line-height: 16px;
  text-align: center;
}
.sidebar-notes__load-error {
  display: flex;
  align-items: start;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px 6px 14px;
  border-bottom: 1px solid var(--border);
  color: var(--danger-fg);
  font-size: 11px;
  overflow-wrap: anywhere;
}
.sidebar-notes__load-error > span {
  display: -webkit-box;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.sidebar-notes__scroll {
  min-height: 0;
  padding-bottom: 6px;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
.sidebar-notes__divider {
  position: relative;
  cursor: row-resize;
  touch-action: none;
}
.sidebar-notes__divider::before,
.sidebar-notes__divider::after {
  position: absolute;
  content: "";
}
.sidebar-notes__divider::before {
  inset: 4px 0;
  background: var(--border);
}
.sidebar-notes__divider::after {
  inset: 3px calc(50% - 13px);
  border-radius: 2px;
  background: var(--muted);
}
.sidebar-notes__divider:hover::after,
.sidebar-notes__divider:focus-visible::after {
  background: var(--accent, var(--text));
}
.sidebar-notes__divider--inactive {
  cursor: default;
}
.sidebar-notes__divider--inactive::after,
.sidebar-notes__divider--inactive:hover::after {
  display: none;
}
.sidebar-notes__collapse .sidebar-notes__chevron {
  margin: 0;
}
.sidebar-notes__plus {
  width: 12px;
  height: 12px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
}
.sidebar-notes__collapse[aria-expanded="true"] .sidebar-notes__chevron {
  transform: rotate(90deg);
}
.sidebar-notes__empty {
  display: block;
  width: calc(100% - 22px);
  margin: 4px 8px 4px 14px;
  padding: 10px;
  border-style: dashed;
  color: var(--muted);
  font-size: 11px;
  text-align: center;
}
.sidebar-notes__empty span {
  color: var(--text);
  text-decoration: underline;
}
</style>
