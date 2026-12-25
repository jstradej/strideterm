import type { AppState, SidebarNoteRecord } from "../shared/types/state.js";
import {
  type SidebarNotesScope,
  SIDEBAR_NOTES_MAX_PER_OWNER,
  type SaveSidebarNote,
  type UndoSidebarNote,
  type SidebarNote,
  INSTALLATION_NOTE_ID,
  type SaveInstallationNote,
  type UndoInstallationNote,
  type InstallationNote,
  INSTALLATION_NOTE_OWNER_ID,
  type SidebarNotes,
  type DeleteSidebarNote,
  type SetSidebarNoteColor,
} from "../shared/sidebar-notes.js";
import { ClientRequestError } from "./shared/client-request-error.js";
import { toSidebarNote } from "./sidebar-notes.js";
import { peerHostName } from "./runtime-peers.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

export interface RuntimeSidebarNotesCtx {
  getWindowProfileId: (windowId: string | undefined) => string | null;
  store: Untyped;
  shared: RuntimeSharedState;
  broadcastState: () => void;
  getState: () => AppState;
}

export function createRuntimeSidebarNotes(ctx: RuntimeSidebarNotesCtx) {
  const { getWindowProfileId, store, shared, broadcastState, getState } = ctx;
  function assertSidebarNotesScope(state: AppState, scope: SidebarNotesScope, windowId: string | undefined): void {
    const profileId = windowId ? getWindowProfileId(windowId) : "default";
    if (scope.profileId !== profileId || !state.profiles.some((profile) => profile.id === profileId)) {
      throw new ClientRequestError("Notes are outside the active profile.", 403);
    }
    if (
      scope.workspaceId !== null &&
      !state.workspaces.some(
        (workspace) => workspace.id === scope.workspaceId && (workspace.profileId || "default") === profileId,
      )
    ) {
      throw new ClientRequestError("Notes workspace is unavailable in the active profile.", 403);
    }
  }
  async function persistNoteRecord(
    key: Pick<SidebarNoteRecord, "owner" | "ownerId" | "id">,
    input: { text?: string; expectedRevision: number },
    assertScope: ((draft: AppState) => void) | null,
  ): Promise<{ note: SidebarNoteRecord; changed: boolean }> {
    const { owner, ownerId } = key;
    const matchesNote = (note: SidebarNoteRecord) =>
      note.id === key.id && note.owner === owner && note.ownerId === ownerId;
    let changed = false;
    const state: AppState = await store.mutate("sidebar-note:update", (draft: AppState) => {
      assertScope?.(draft);
      const notes = (draft.sidebarNotes ??= []);
      const note = notes.find(matchesNote);
      if ((note?.revision ?? 0) !== input.expectedRevision) {
        throw new ClientRequestError("This note has changed. Reload it before trying again.", 409);
      }
      if (input.text !== undefined) {
        if (!note) {
          if (
            owner !== "installation" &&
            notes.filter((entry) => entry.owner === owner && entry.ownerId === ownerId).length >=
              SIDEBAR_NOTES_MAX_PER_OWNER
          ) {
            throw new ClientRequestError(
              `A profile or workspace holds at most ${SIDEBAR_NOTES_MAX_PER_OWNER} notes. Reuse an existing note.`,
              409,
            );
          }
          notes.unshift({
            id: key.id,
            text: input.text,
            owner,
            ownerId,
            revision: 1,
            updatedAt: new Date().toISOString(),
          });
          changed = true;
          return;
        }
        if (input.text === note.text) return;
        if (note.revision === Number.MAX_SAFE_INTEGER) throw new Error("This note has reached its revision limit.");
        note.previousText = note.text;
        note.text = input.text;
      } else {
        if (note?.previousText === undefined)
          throw new ClientRequestError("There is no previous saved text to undo.", 409);
        if (note.revision === Number.MAX_SAFE_INTEGER) throw new Error("This note has reached its revision limit.");
        note.text = note.previousText;
        delete note.previousText;
      }
      note.revision++;
      note.updatedAt = new Date().toISOString();
      changed = true;
    });
    const savedNote = state.sidebarNotes?.find(matchesNote);
    if (!savedNote) throw new Error("The note could not be saved.");
    return { note: savedNote, changed };
  }
  async function persistSidebarNote(
    input: SaveSidebarNote | UndoSidebarNote,
    windowId?: string,
    assertCurrent?: () => void,
  ): Promise<SidebarNote> {
    const owner = input.workspaceId === null ? "profile" : "workspace";
    const { note, changed } = await persistNoteRecord(
      { owner, ownerId: input.workspaceId ?? input.profileId, id: input.id },
      { text: "text" in input ? input.text : undefined, expectedRevision: input.expectedRevision },
      (draft) => {
        assertSidebarNotesScope(draft, input, windowId);
        assertCurrent?.();
      },
    );
    if (changed) {
      shared.sidebarNotesRevisions.set(
        input.profileId,
        (shared.sidebarNotesRevisions.get(input.profileId) ?? shared.sidebarNotesRevisionBase) + 1,
      );
      broadcastState();
    }
    return toSidebarNote(note);
  }
  function installationNoteOf(state: AppState): SidebarNote {
    const record = state.sidebarNotes?.find((note) => note.owner === "installation");
    return record ? toSidebarNote(record) : { id: INSTALLATION_NOTE_ID, text: "", revision: 0, canUndo: false };
  }
  async function persistInstallationNote(
    input: SaveInstallationNote | UndoInstallationNote,
  ): Promise<InstallationNote> {
    const { note, changed } = await persistNoteRecord(
      { owner: "installation", ownerId: INSTALLATION_NOTE_OWNER_ID, id: INSTALLATION_NOTE_ID },
      { text: "text" in input ? input.text : undefined, expectedRevision: input.expectedRevision },
      null,
    );
    if (changed) {
      shared.installationNoteRevision++;
      broadcastState();
    }
    return { note: toSidebarNote(note), installationName: peerHostName() };
  }

  return {
    api: {
      listSidebarNotes(scope: SidebarNotesScope, windowId?: string): SidebarNotes {
        const state = getState();
        assertSidebarNotesScope(state, scope, windowId);
        const result: SidebarNotes = { global: [], workspace: [] };
        for (const note of state.sidebarNotes ?? []) {
          if (note.owner === "profile" && note.ownerId === scope.profileId) {
            result.global.push(toSidebarNote(note));
          } else if (note.owner === "workspace" && note.ownerId === scope.workspaceId) {
            result.workspace.push(toSidebarNote(note));
          }
        }
        return result;
      },
      getInstallationNote(): InstallationNote {
        return { note: installationNoteOf(getState()), installationName: peerHostName() };
      },
      saveInstallationNote(input: SaveInstallationNote): Promise<InstallationNote> {
        return persistInstallationNote(input);
      },
      undoInstallationNote(input: UndoInstallationNote): Promise<InstallationNote> {
        return persistInstallationNote(input);
      },
      saveSidebarNote(input: SaveSidebarNote, windowId?: string, assertCurrent?: () => void): Promise<SidebarNote> {
        return persistSidebarNote(input, windowId, assertCurrent);
      },
      undoSidebarNote(input: UndoSidebarNote, windowId?: string): Promise<SidebarNote> {
        return persistSidebarNote(input, windowId);
      },
      async deleteSidebarNote(input: DeleteSidebarNote, windowId?: string): Promise<void> {
        const owner = input.workspaceId === null ? "profile" : "workspace";
        const ownerId = input.workspaceId ?? input.profileId;
        let removed = false;
        await store.mutate("sidebar-note:delete", (draft: AppState) => {
          assertSidebarNotesScope(draft, input, windowId);
          const notes = draft.sidebarNotes ?? [];
          const index = notes.findIndex(
            (note) => note.id === input.id && note.owner === owner && note.ownerId === ownerId,
          );
          if (index < 0) return;
          if (notes[index].revision !== input.expectedRevision) {
            throw new ClientRequestError("This note has changed. Reload it before trying again.", 409);
          }
          notes.splice(index, 1);
          removed = true;
        });
        if (removed) {
          shared.sidebarNotesRevisions.set(
            input.profileId,
            (shared.sidebarNotesRevisions.get(input.profileId) ?? shared.sidebarNotesRevisionBase) + 1,
          );
          broadcastState();
        }
      },
      async setSidebarNoteColor(input: SetSidebarNoteColor, windowId?: string): Promise<SidebarNote> {
        const owner = input.workspaceId === null ? "profile" : "workspace";
        const ownerId = input.workspaceId ?? input.profileId;
        const matches = (entry: SidebarNoteRecord) =>
          entry.id === input.id && entry.owner === owner && entry.ownerId === ownerId;
        let changed = false;
        const state: AppState = await store.mutate("sidebar-note:color", (draft: AppState) => {
          assertSidebarNotesScope(draft, input, windowId);
          const note = draft.sidebarNotes?.find(matches);
          if (!note) throw new ClientRequestError("This note no longer exists.", 404);
          if ((note.color ?? null) === input.color) return;
          if (input.color) note.color = input.color;
          else delete note.color;
          changed = true;
        });
        if (changed) {
          shared.sidebarNotesRevisions.set(
            input.profileId,
            (shared.sidebarNotesRevisions.get(input.profileId) ?? shared.sidebarNotesRevisionBase) + 1,
          );
          broadcastState();
        }
        const saved = state.sidebarNotes?.find(matches);
        if (!saved) throw new ClientRequestError("This note no longer exists.", 404);
        return toSidebarNote(saved);
      },
    },
  };
}
