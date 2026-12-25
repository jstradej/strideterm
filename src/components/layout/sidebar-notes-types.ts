import type { SidebarNote, SidebarNotesScope } from "../../../electron/shared/sidebar-notes.js";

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
