import type { SidebarNote, SidebarNoteColor, SidebarNotesScope } from "../../../electron/shared/sidebar-notes.js";

export type SectionKind = "tab" | "workspace" | "global" | "installation";

export type ResizableKind = Exclude<SectionKind, "tab">;

export type PanelWeights = Record<ResizableKind, number>;

export type Mutation = "save" | "undo";

export interface Draft extends SidebarNote {
  storedText: string;
  colorPending: boolean;
  pending: Mutation | null;
  failed: Mutation | null;
  error: string;
  latest: SidebarNote | null;
}

export interface Collection {
  scope: SidebarNotesScope;
  notes: Draft[];
}

export interface TabDraft {
  viewId: string;
  text: string;
  editing: boolean;
  pending: boolean;
  error: string;
}

export type EditorKind = "tab" | "note" | "installation";

export interface GlobalCard {
  key: string;
  hostId: string | null;
  online: boolean;
  current: { draft: Draft; name: string } | null;
  editing: boolean;
  loadError: string;
  /** The host is too old to have a global note; shown as a muted line, not as a failure. */
  unsupported: string;
  loadGeneration: number;
  mutations: number;
}

export interface SidebarNoteSection {
  label: string;
  placeholder: string;
  collection: Collection;
}

/** Read helpers of the panel that the global note card renders with. */
export interface GlobalCardView {
  cardOrigin: (card: GlobalCard) => string;
  ageOf: (note: Draft) => string;
  editedTitle: (note: Draft) => string;
  noteStatus: (note: Draft) => "saving" | "undoing" | "unsaved" | "saved" | "new" | "";
  editorStyle: (kind: EditorKind) => { height: string; maxHeight: string } | undefined;
  editorHeight: (kind: EditorKind) => number | null;
}

/** Read helpers of the panel that a note item renders with. */
export interface SidebarNoteView extends Pick<
  GlobalCardView,
  "ageOf" | "editedTitle" | "noteStatus" | "editorStyle" | "editorHeight"
> {
  isOpen: (collection: Collection, note: Draft) => boolean;
  titleOf: (text: string) => string;
  previewOf: (text: string) => string;
  COLOR_OPTIONS: { color: SidebarNoteColor | null; label: string }[];
}
