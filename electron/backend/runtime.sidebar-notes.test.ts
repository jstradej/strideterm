import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { normalizeState } from "./default-state.js";
import {
  SIDEBAR_NOTE_ID_MAX_LENGTH,
  SIDEBAR_NOTES_MAX_PER_OWNER,
  saveSidebarNoteSchema,
} from "../shared/sidebar-notes.js";
import { createStore } from "./store.js";
import { createCredentialStore } from "./shared/credential-store.js";
import { REMOTE_ACCESS_TOKEN_REF } from "./shared/connection-secret.js";
import { readFileContent, withCallerProfile } from "./file-manager.js";
import { registerRuntimeCleanup, tempPaths, createFixture, fixtures } from "../../test/helpers/runtime-harness.js";

vi.mock("./logger.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockLogger(importOriginal),
);
vi.mock("./account/account-manager.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockAccountManager(importOriginal),
);
vi.mock("./notifications/classifier.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClassifier(importOriginal),
);
vi.mock("./claude-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClaudeHookConfig(importOriginal),
);
vi.mock("./opencode-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockOpencodeHookConfig(importOriginal),
);

registerRuntimeCleanup();

describe("file access follows the caller's profile (security review 2026-09-30, 2d)", () => {
  test("the runtime's allowed roots, for a caller bound to a profile, are that profile's workspaces only", async () => {
    // realpath: on macOS os.tmpdir() is under /var, which the file manager refuses as a system path.
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-fm-profile-")));
    tempPaths.push(dir);
    const rootDefault = path.join(dir, "default-repo");
    const rootOther = path.join(dir, "other-repo");
    await fs.mkdir(rootDefault);
    await fs.mkdir(rootOther);
    await fs.writeFile(path.join(rootDefault, "note.txt"), "default note");
    await fs.writeFile(path.join(rootOther, "secret.txt"), "other secret");
    const pane = { id: "shell", title: "Shell", command: "", shell: true, startup: "default" };
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "ws-default",
        profiles: [
          { id: "default", name: "Default", color: "#fff" },
          { id: "other", name: "Other", color: "#000" },
        ],
        projects: [
          {
            id: "ws-default",
            name: "D",
            kind: "terminal",
            profileId: "default",
            cwd: rootDefault,
            activePanelId: "shell",
            panels: [pane],
          },
          {
            id: "ws-other",
            name: "O",
            kind: "terminal",
            profileId: "other",
            cwd: rootOther,
            activePanelId: "shell",
            panels: [pane],
          },
        ],
        windowSlots: [{ id: "win-1", profileId: "default", activeWorkspaceId: "ws-default" }],
      },
    });
    fixtures.push(fixture);

    const readAs = (profile: string | undefined, root: string, file: string) =>
      withCallerProfile(profile, () => readFileContent(root, file));

    expect((await readAs("default", rootDefault, "note.txt")).content).toBe("default note");
    await expect(readAs("default", rootOther, "secret.txt")).rejects.toThrow(/Root path not allowed/);
    expect((await readAs("other", rootOther, "secret.txt")).content).toBe("other secret");
    await expect(readAs("other", rootDefault, "note.txt")).rejects.toThrow(/Root path not allowed/);
    // A caller bound to no profile (the desktop's own IPC) keeps every workspace's roots.
    expect((await readAs(undefined, rootOther, "secret.txt")).content).toBe("other secret");
  });
});

describe("sidebar notes", () => {
  test("keeps notes and one preceding saved text across store reloads", async () => {
    const fixture = await createFixture({ dependencies: { createStore } });
    fixtures.push(fixture);
    const { runtime } = fixture;
    const scope = { profileId: "default", workspaceId: null };
    const id = "note";
    const updatedAt = expect.any(String);
    await expect(runtime.saveSidebarNote({ ...scope, id, text: "", expectedRevision: 0 })).resolves.toEqual({
      id,
      text: "",
      revision: 1,
      canUndo: false,
      updatedAt,
    });
    const updated = { id, text: "New text\r\n  including whitespace ", revision: 2, canUndo: true, updatedAt };
    const saves = await Promise.allSettled([
      runtime.saveSidebarNote({ ...scope, id, text: updated.text, expectedRevision: 1 }),
      runtime.saveSidebarNote({ ...scope, id, text: "stale write", expectedRevision: 1 }),
    ]);
    expect(saves).toMatchObject([{ status: "fulfilled", value: updated }, { status: "rejected" }]);
    await expect(runtime.saveSidebarNote({ ...scope, id, text: updated.text, expectedRevision: 2 })).resolves.toEqual(
      updated,
    );
    expect(runtime.getPayload().appState).not.toHaveProperty("sidebarNotes");

    const statePath = path.join(fixture.userDataPath, "strideterm-state.json");
    const reloadedStore = await createStore(statePath);
    expect(reloadedStore.getState().sidebarNotes).toEqual([
      { id, owner: "profile", ownerId: "default", text: updated.text, revision: 2, previousText: "", updatedAt },
    ]);

    await expect(runtime.undoSidebarNote({ ...scope, id, expectedRevision: 2 })).resolves.toEqual({
      id,
      text: "",
      revision: 3,
      canUndo: false,
      updatedAt,
    });
    await expect(runtime.undoSidebarNote({ ...scope, id, expectedRevision: 3 })).rejects.toThrow(/no previous/);
    expect((await createStore(statePath)).getState().sidebarNotes).toEqual([
      { id, owner: "profile", ownerId: "default", text: "", revision: 3, updatedAt },
    ]);
  });

  test("records when the text last changed, and not when a save changes nothing", async () => {
    const fixture = await createFixture();
    fixtures.push(fixture);
    const { runtime } = fixture;
    const note = { profileId: "default", workspaceId: null, id: "n" };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-20T10:00:00.000Z"));
      await runtime.saveSidebarNote({ ...note, text: "a", expectedRevision: 0 });
      vi.setSystemTime(new Date("2026-11-20T10:05:00.000Z"));
      await expect(runtime.saveSidebarNote({ ...note, text: "a", expectedRevision: 1 })).resolves.toMatchObject({
        updatedAt: "2026-11-20T10:00:00.000Z",
      });
      await expect(runtime.saveSidebarNote({ ...note, text: "b", expectedRevision: 1 })).resolves.toMatchObject({
        updatedAt: "2026-11-20T10:05:00.000Z",
      });
      vi.setSystemTime(new Date("2026-11-20T11:00:00.000Z"));
      await expect(runtime.undoSidebarNote({ ...note, expectedRevision: 2 })).resolves.toMatchObject({
        text: "a",
        updatedAt: "2026-11-20T11:00:00.000Z",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("keeps a stored note whose timestamp is missing or unreadable, without the timestamp", () => {
    const record = { owner: "profile", ownerId: "default", text: "t", revision: 1 };
    const state = normalizeState({
      sidebarNotes: [
        { ...record, id: "old" },
        { ...record, id: "bad", updatedAt: "yesterday" },
        { ...record, id: "good", updatedAt: "2026-11-20T10:00:00.000Z" },
      ],
    });
    expect(state.sidebarNotes).toEqual([
      { ...record, id: "old" },
      { ...record, id: "bad" },
      { ...record, id: "good", updatedAt: "2026-11-20T10:00:00.000Z" },
    ]);
  });

  test("counts changes per profile in the payload, without note text", async () => {
    const fixture = await createFixture({
      initialState: {
        profiles: [{ id: "default" }, { id: "other" }],
        windowSlots: [
          { id: "win-local", profileId: "default" },
          { id: "win-other", profileId: "other" },
        ],
      },
    });
    fixtures.push(fixture);
    const { runtime } = fixture;
    const counters = () =>
      (runtime.getPayload() as { sidebarNotesRevisions: Record<string, number> }).sidebarNotesRevisions;
    const mine = { profileId: "default", workspaceId: null, id: "n" };
    expect(counters()).toEqual({});
    await runtime.saveSidebarNote({ ...mine, text: "secret note text", expectedRevision: 0 }, "win-local");
    const first = counters().default;
    expect(first).toBeGreaterThan(0);
    expect(counters()).toEqual({ default: first });
    await runtime.saveSidebarNote({ ...mine, text: "secret note text", expectedRevision: 1 }, "win-local");
    expect(counters()).toEqual({ default: first });
    await runtime.saveSidebarNote({ ...mine, text: "changed", expectedRevision: 1 }, "win-local");
    expect(counters()).toEqual({ default: first + 1 });
    await runtime.undoSidebarNote({ ...mine, expectedRevision: 2 }, "win-local");
    expect(counters()).toEqual({ default: first + 2 });
    await expect(
      runtime.saveSidebarNote({ ...mine, text: "stale", expectedRevision: 1 }, "win-local"),
    ).rejects.toThrow();
    expect(counters()).toEqual({ default: first + 2 });
    await runtime.saveSidebarNote({ ...mine, profileId: "other", text: "x", expectedRevision: 0 }, "win-other");
    expect(counters().default).toBe(first + 2);
    expect(counters().other).toBeGreaterThan(0);
    expect(JSON.stringify(runtime.getPayload())).not.toContain("secret note text");
  });

  describe("installation note", () => {
    const counter = (runtime: { getPayload(): unknown }) =>
      (runtime.getPayload() as { installationNoteRevision: number }).installationNoteRevision;

    test("is empty and unstored until the first save", async () => {
      const fixture = await createFixture({ dependencies: { createStore } });
      fixtures.push(fixture);
      const { runtime } = fixture;
      expect(runtime.getInstallationNote()).toEqual({
        note: { id: "global", text: "", revision: 0, canUndo: false },
        installationName: expect.any(String),
      });
      expect(runtime.getInstallationNote().installationName).not.toBe("");
      const store = await createStore(path.join(fixture.userDataPath, "strideterm-state.json"));
      expect(store.getState().sidebarNotes ?? []).toEqual([]);
    });

    test("saves, refuses a stale write, undoes, and survives a reload", async () => {
      const fixture = await createFixture({ dependencies: { createStore } });
      fixtures.push(fixture);
      const { runtime } = fixture;
      const updatedAt = expect.any(String);
      const first = await runtime.saveInstallationNote({ text: "one", expectedRevision: 0 });
      expect(first.note).toEqual({ id: "global", text: "one", revision: 1, canUndo: false, updatedAt });
      const saves = await Promise.allSettled([
        runtime.saveInstallationNote({ text: "two", expectedRevision: 1 }),
        runtime.saveInstallationNote({ text: "stale", expectedRevision: 1 }),
      ]);
      expect(saves).toMatchObject([{ status: "fulfilled" }, { status: "rejected", reason: { status: 409 } }]);
      await expect(runtime.saveInstallationNote({ text: "x", expectedRevision: 1 })).rejects.toThrow(/has changed/);
      expect(runtime.getInstallationNote().note).toEqual({
        id: "global",
        text: "two",
        revision: 2,
        canUndo: true,
        updatedAt,
      });

      const statePath = path.join(fixture.userDataPath, "strideterm-state.json");
      expect((await createStore(statePath)).getState().sidebarNotes).toEqual([
        {
          id: "global",
          owner: "installation",
          ownerId: "local",
          text: "two",
          revision: 2,
          previousText: "one",
          updatedAt,
        },
      ]);

      await expect(runtime.undoInstallationNote({ expectedRevision: 2 })).resolves.toMatchObject({
        note: { text: "one", revision: 3, canUndo: false },
      });
      await expect(runtime.undoInstallationNote({ expectedRevision: 3 })).rejects.toThrow(/no previous/);
    });

    test("records when the text last changed, and not for a save that changes nothing", async () => {
      const fixture = await createFixture();
      fixtures.push(fixture);
      const { runtime } = fixture;
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2026-11-20T10:00:00.000Z"));
        await runtime.saveInstallationNote({ text: "a", expectedRevision: 0 });
        vi.setSystemTime(new Date("2026-11-20T10:05:00.000Z"));
        await expect(runtime.saveInstallationNote({ text: "a", expectedRevision: 1 })).resolves.toMatchObject({
          note: { updatedAt: "2026-11-20T10:00:00.000Z" },
        });
        await expect(runtime.saveInstallationNote({ text: "b", expectedRevision: 1 })).resolves.toMatchObject({
          note: { updatedAt: "2026-11-20T10:05:00.000Z" },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    test("needs no profile, window or scope, and is not a profile note", async () => {
      const fixture = await createFixture({
        initialState: { profiles: [{ id: "default" }, { id: "other" }] },
      });
      fixtures.push(fixture);
      const { runtime } = fixture;
      await runtime.saveInstallationNote({ text: "shared", expectedRevision: 0 });
      expect(runtime.getInstallationNote().note.text).toBe("shared");
      expect(runtime.listSidebarNotes({ profileId: "default", workspaceId: null })).toEqual({
        global: [],
        workspace: [],
      });
    });

    test("normalization keeps one installation record and drops a foreign owner id or note id", () => {
      const record = { owner: "installation", text: "t", revision: 1 };
      const state = normalizeState({
        sidebarNotes: [
          { ...record, ownerId: "local", id: "global", text: "kept" },
          { ...record, ownerId: "local", id: "global", text: "duplicate" },
          { ...record, ownerId: "somebody", id: "global" },
          { ...record, ownerId: "local", id: "another" },
        ],
      });
      expect(state.sidebarNotes).toEqual([{ ...record, ownerId: "local", id: "global", text: "kept" }]);
    });

    test("the counter starts at the clock, moves only on a real change and holds no text", async () => {
      const fixture = await createFixture();
      fixtures.push(fixture);
      const { runtime } = fixture;
      const start = counter(runtime);
      expect(start).toBeGreaterThan(1_000_000_000_000);
      await runtime.saveInstallationNote({ text: "secret installation text", expectedRevision: 0 });
      expect(counter(runtime)).toBe(start + 1);
      await runtime.saveInstallationNote({ text: "secret installation text", expectedRevision: 1 });
      expect(counter(runtime)).toBe(start + 1);
      await expect(runtime.saveInstallationNote({ text: "stale", expectedRevision: 0 })).rejects.toThrow();
      expect(counter(runtime)).toBe(start + 1);
      await runtime.saveInstallationNote({ text: "changed", expectedRevision: 1 });
      await runtime.undoInstallationNote({ expectedRevision: 2 });
      expect(counter(runtime)).toBe(start + 3);
      expect(JSON.stringify(runtime.getPayload())).not.toContain("secret installation text");
    });
  });

  test("the schema refuses an over-long note, profile or workspace id", () => {
    const valid = { profileId: "default", workspaceId: null, id: "n", text: "", expectedRevision: 0 };
    const long = "x".repeat(SIDEBAR_NOTE_ID_MAX_LENGTH + 1);
    expect(saveSidebarNoteSchema.safeParse(valid).success).toBe(true);
    expect(saveSidebarNoteSchema.safeParse({ ...valid, id: "x".repeat(SIDEBAR_NOTE_ID_MAX_LENGTH) }).success).toBe(
      true,
    );
    expect(saveSidebarNoteSchema.safeParse({ ...valid, id: long }).success).toBe(false);
    expect(saveSidebarNoteSchema.safeParse({ ...valid, profileId: long }).success).toBe(false);
    expect(saveSidebarNoteSchema.safeParse({ ...valid, workspaceId: long }).success).toBe(false);
  });

  test("refuses a new note past the per-owner cap, but still edits existing ones", async () => {
    const fixture = await createFixture({
      initialState: {
        profiles: [{ id: "default" }],
        workspaces: [{ id: "mine", profileId: "default", name: "Mine", cwd: "/tmp/mine" }],
        windowSlots: [{ id: "win-local", profileId: "default", activeWorkspaceId: "mine" }],
      },
    });
    fixtures.push(fixture);
    const { runtime } = fixture;
    const global = { profileId: "default", workspaceId: null };
    for (let index = 0; index < SIDEBAR_NOTES_MAX_PER_OWNER; index++) {
      await runtime.saveSidebarNote({ ...global, id: `n${index}`, text: "x", expectedRevision: 0 }, "win-local");
    }
    await expect(
      runtime.saveSidebarNote({ ...global, id: "one-too-many", text: "x", expectedRevision: 0 }, "win-local"),
    ).rejects.toThrow(new RegExp(`at most ${SIDEBAR_NOTES_MAX_PER_OWNER} notes`));
    await expect(
      runtime.saveSidebarNote({ ...global, id: "n0", text: "edited", expectedRevision: 1 }, "win-local"),
    ).resolves.toMatchObject({ id: "n0", text: "edited", revision: 2 });
    await expect(
      runtime.saveSidebarNote(
        { profileId: "default", workspaceId: "mine", id: "w0", text: "x", expectedRevision: 0 },
        "win-local",
      ),
    ).resolves.toMatchObject({ id: "w0" });
    expect(runtime.listSidebarNotes({ ...global }, "win-local").global).toHaveLength(SIDEBAR_NOTES_MAX_PER_OWNER);
  });

  test("scopes profile and workspace notes to the window's profile", async () => {
    const fixture = await createFixture({
      initialState: {
        profiles: [{ id: "default" }, { id: "other" }],
        workspaces: [
          { id: "mine", profileId: "default", name: "Shared name", cwd: "/tmp/shared" },
          { id: "theirs", profileId: "other", name: "Shared name", cwd: "/tmp/shared" },
        ],
        windowSlots: [
          { id: "win-local", profileId: "default", activeWorkspaceId: "mine" },
          { id: "win-other", profileId: "other", activeWorkspaceId: "theirs" },
        ],
      },
    });
    fixtures.push(fixture);
    const { runtime } = fixture;
    const mine = { profileId: "default", workspaceId: "mine" };
    const global = { ...mine, workspaceId: null };
    const theirs = { profileId: "other", workspaceId: "theirs" };
    const input = { id: "same-id", expectedRevision: 0 };
    const globalNote = await runtime.saveSidebarNote({ ...global, ...input, text: "Global" }, "win-local");
    const recentGlobalNote = await runtime.saveSidebarNote(
      { ...global, ...input, id: "recent", text: "Recent" },
      "win-local",
    );
    const ownNote = await runtime.saveSidebarNote({ ...mine, ...input, text: "Mine" }, "win-local");
    const otherNote = await runtime.saveSidebarNote({ ...theirs, ...input, text: "Theirs" }, "win-other");
    expect(runtime.listSidebarNotes(mine, "win-local")).toEqual({
      global: [recentGlobalNote, globalNote],
      workspace: [ownNote],
    });
    expect(runtime.listSidebarNotes(theirs, "win-other")).toEqual({ global: [], workspace: [otherNote] });
    expect(() => runtime.listSidebarNotes(theirs, "win-local")).toThrow(/active profile/);
    expect(() => runtime.listSidebarNotes(mine, "unknown-window")).toThrow(/active profile/);
    await expect(
      runtime.saveSidebarNote({ ...mine, ...input, workspaceId: "theirs", text: "Cross-profile" }, "win-local"),
    ).rejects.toThrow(/active profile/);
    await expect(runtime.undoSidebarNote({ ...theirs, ...input, expectedRevision: 1 }, "win-local")).rejects.toThrow(
      /active profile/,
    );
  });
});

describe("sidebar notes: delete", () => {
  async function deleteFixture() {
    const fixture = await createFixture({
      initialState: {
        profiles: [{ id: "default" }, { id: "other" }],
        workspaces: [
          { id: "mine", profileId: "default", name: "Mine", cwd: "/tmp/mine" },
          { id: "theirs", profileId: "other", name: "Theirs", cwd: "/tmp/theirs" },
        ],
        windowSlots: [
          { id: "win-local", profileId: "default", activeWorkspaceId: "mine" },
          { id: "win-other", profileId: "other", activeWorkspaceId: "theirs" },
        ],
      },
    });
    fixtures.push(fixture);
    return fixture;
  }

  test("removes a note, bumps the counter, and is a no-op for one that is already gone", async () => {
    const { runtime } = await deleteFixture();
    const scope = { profileId: "default", workspaceId: "mine" };
    const keep = await runtime.saveSidebarNote(
      { ...scope, id: "keep", text: "Keep", expectedRevision: 0 },
      "win-local",
    );
    await runtime.saveSidebarNote({ ...scope, id: "gone", text: "Gone", expectedRevision: 0 }, "win-local");
    const before = runtime.getPayload().sidebarNotesRevisions?.default ?? 0;
    await expect(
      runtime.deleteSidebarNote({ ...scope, id: "gone", expectedRevision: 1 }, "win-local"),
    ).resolves.toBeUndefined();
    expect(runtime.listSidebarNotes(scope, "win-local").workspace).toEqual([keep]);
    expect(runtime.getPayload().sidebarNotesRevisions?.default).toBe(before + 1);
    await expect(
      runtime.deleteSidebarNote({ ...scope, id: "gone", expectedRevision: 1 }, "win-local"),
    ).resolves.toBeUndefined();
    expect(runtime.getPayload().sidebarNotesRevisions?.default).toBe(before + 1);
  });

  test("refuses a stale revision and another profile's scope", async () => {
    const { runtime } = await deleteFixture();
    const scope = { profileId: "default", workspaceId: null };
    await runtime.saveSidebarNote({ ...scope, id: "n", text: "One", expectedRevision: 0 }, "win-local");
    await runtime.saveSidebarNote({ ...scope, id: "n", text: "Two", expectedRevision: 1 }, "win-local");
    await expect(runtime.deleteSidebarNote({ ...scope, id: "n", expectedRevision: 1 }, "win-local")).rejects.toThrow(
      /has changed/,
    );
    await expect(
      runtime.deleteSidebarNote(
        { profileId: "other", workspaceId: "theirs", id: "n", expectedRevision: 2 },
        "win-local",
      ),
    ).rejects.toThrow(/active profile/);
    expect(runtime.listSidebarNotes(scope, "win-local").global).toHaveLength(1);
  });

  test("never touches the installation note", async () => {
    const { runtime } = await deleteFixture();
    await runtime.saveInstallationNote({ text: "Installation", expectedRevision: 0 });
    const scope = { profileId: "default", workspaceId: null };
    for (const id of ["global", "local"]) {
      await runtime.deleteSidebarNote({ ...scope, id, expectedRevision: 1 }, "win-local");
    }
    expect(runtime.getInstallationNote().note).toMatchObject({ text: "Installation", revision: 1 });
  });
});

describe("sidebar notes: colour", () => {
  async function colourFixture() {
    const fixture = await createFixture({
      initialState: {
        profiles: [{ id: "default" }, { id: "other" }],
        workspaces: [
          { id: "mine", profileId: "default", name: "Mine", cwd: "/tmp/mine" },
          { id: "theirs", profileId: "other", name: "Theirs", cwd: "/tmp/theirs" },
        ],
        windowSlots: [
          { id: "win-local", profileId: "default", activeWorkspaceId: "mine" },
          { id: "win-other", profileId: "other", activeWorkspaceId: "theirs" },
        ],
      },
    });
    fixtures.push(fixture);
    return fixture;
  }
  const counter = (runtime: { getPayload(): { sidebarNotesRevisions?: Record<string, number> } }) =>
    runtime.getPayload().sidebarNotesRevisions?.default ?? 0;

  test("sets and clears a colour without touching revision, previous text or age", async () => {
    const { runtime } = await colourFixture();
    const scope = { profileId: "default", workspaceId: "mine" };
    await runtime.saveSidebarNote({ ...scope, id: "n", text: "One", expectedRevision: 0 }, "win-local");
    const saved = await runtime.saveSidebarNote({ ...scope, id: "n", text: "Two", expectedRevision: 1 }, "win-local");
    const before = counter(runtime);
    const red = await runtime.setSidebarNoteColor({ ...scope, id: "n", color: "red" }, "win-local");
    expect(red).toEqual({ ...saved, color: "red" });
    expect(counter(runtime)).toBe(before + 1);
    expect(runtime.listSidebarNotes(scope, "win-local").workspace).toEqual([red]);
    const cleared = await runtime.setSidebarNoteColor({ ...scope, id: "n", color: null }, "win-local");
    expect(cleared).toEqual(saved);
    expect(cleared).not.toHaveProperty("color");
    expect(counter(runtime)).toBe(before + 2);
  });

  test("bumps the counter only on a real change", async () => {
    const { runtime } = await colourFixture();
    const scope = { profileId: "default", workspaceId: null };
    await runtime.saveSidebarNote({ ...scope, id: "n", text: "One", expectedRevision: 0 }, "win-local");
    await runtime.setSidebarNoteColor({ ...scope, id: "n", color: null }, "win-local");
    const before = counter(runtime);
    await runtime.setSidebarNoteColor({ ...scope, id: "n", color: "green" }, "win-local");
    await runtime.setSidebarNoteColor({ ...scope, id: "n", color: "green" }, "win-local");
    expect(counter(runtime)).toBe(before + 1);
  });

  test("a text save with the old revision still succeeds after a colour change", async () => {
    const { runtime } = await colourFixture();
    const scope = { profileId: "default", workspaceId: "mine" };
    await runtime.saveSidebarNote({ ...scope, id: "n", text: "One", expectedRevision: 0 }, "win-local");
    await runtime.setSidebarNoteColor({ ...scope, id: "n", color: "orange" }, "win-local");
    await expect(
      runtime.saveSidebarNote({ ...scope, id: "n", text: "Two", expectedRevision: 1 }, "win-local"),
    ).resolves.toMatchObject({ text: "Two", revision: 2, color: "orange" });
  });

  test("refuses another profile's scope, a missing note, and never colours the installation note", async () => {
    const { runtime } = await colourFixture();
    const scope = { profileId: "default", workspaceId: null };
    await runtime.saveSidebarNote({ ...scope, id: "n", text: "One", expectedRevision: 0 }, "win-local");
    await expect(
      runtime.setSidebarNoteColor({ profileId: "other", workspaceId: "theirs", id: "n", color: "red" }, "win-local"),
    ).rejects.toThrow(/active profile/);
    await expect(
      runtime.setSidebarNoteColor({ ...scope, id: "missing", color: "red" }, "win-local"),
    ).rejects.toMatchObject({ status: 404, message: "This note no longer exists." });
    await runtime.saveInstallationNote({ text: "Installation", expectedRevision: 0 });
    for (const id of ["global", "local"]) {
      await expect(runtime.setSidebarNoteColor({ ...scope, id, color: "red" }, "win-local")).rejects.toMatchObject({
        status: 404,
      });
    }
    expect(runtime.getInstallationNote().note).not.toHaveProperty("color");
    expect(runtime.listSidebarNotes(scope, "win-local").global[0]).not.toHaveProperty("color");
  });
});

// The remote-access master token lives in the credential store, never in strideterm-state.json.
describe("remote-access token storage", () => {
  async function tokenFixture({ stateToken, storedToken }: { stateToken?: string; storedToken?: string }) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-runtime-token-"));
    const statePath = path.join(dataDir, "strideterm-state.json");
    const credentialsPath = path.join(dataDir, "credentials.json");
    if (stateToken !== undefined) {
      const seeded = normalizeState({});
      seeded.settings.remoteAccess.token = stateToken;
      await fs.writeFile(statePath, JSON.stringify(seeded, null, 2), "utf8");
    }
    if (storedToken !== undefined) {
      const seededCredentials = await createCredentialStore(credentialsPath);
      await seededCredentials.setSecret(REMOTE_ACCESS_TOKEN_REF, storedToken);
    }
    const fixture = await createFixture({
      dataDir,
      dependencies: { createStore: (target: string) => createStore(target) },
    });
    fixtures.push(fixture);
    const onDisk = async () => JSON.parse(await fs.readFile(statePath, "utf8")).settings.remoteAccess.token;
    const inCredentialStore = async () =>
      (await createCredentialStore(credentialsPath)).getSecret(REMOTE_ACCESS_TOKEN_REF);
    // The runtime's own state (the fixture's `store` is an unused in-memory one: this test needs the real file store).
    const inMemory = () => fixture.runtime.getPayload().appState.settings.remoteAccess.token;
    return { fixture, onDisk, inCredentialStore, inMemory, statePath };
  }

  test("legacy install: the state file's token is moved to the credential store and dropped from the file", async () => {
    const { onDisk, inCredentialStore, inMemory } = await tokenFixture({ stateToken: "legacy-token" });
    expect(inMemory()).toBe("legacy-token");
    expect(await inCredentialStore()).toBe("legacy-token");
    expect(await onDisk()).toBe("");
  });

  test("migrated install: the stored token is adopted, the file stays blank", async () => {
    const { onDisk, inCredentialStore, inMemory } = await tokenFixture({ stateToken: "", storedToken: "stored-token" });
    expect(inMemory()).toBe("stored-token");
    expect(await inCredentialStore()).toBe("stored-token");
    expect(await onDisk()).toBe("");
  });

  test("when the file and the credential store disagree, the credential store wins", async () => {
    const { onDisk, inCredentialStore, inMemory } = await tokenFixture({
      stateToken: "state-file-token",
      storedToken: "stored-token",
    });
    expect(inMemory()).toBe("stored-token");
    expect(await inCredentialStore()).toBe("stored-token");
    expect(await onDisk()).toBe("");
  });

  test("blank file and empty credential store: a token is generated and stored", async () => {
    const { onDisk, inCredentialStore, inMemory } = await tokenFixture({ stateToken: "" });
    expect(inMemory().length).toBeGreaterThanOrEqual(43);
    expect(await inCredentialStore()).toBe(inMemory());
    expect(await onDisk()).toBe("");
  });

  test("brand-new install: the default token is stored, the file carries none", async () => {
    const { onDisk, inCredentialStore, inMemory } = await tokenFixture({});
    expect(inMemory().length).toBeGreaterThanOrEqual(43);
    expect(await inCredentialStore()).toBe(inMemory());
    expect(await onDisk()).toBe("");
  });

  test("regenerateRemoteToken changes memory and credential store, never the file", async () => {
    const { fixture, onDisk, inCredentialStore, inMemory } = await tokenFixture({ stateToken: "legacy-token" });
    await fixture.runtime.regenerateRemoteToken();
    expect(inMemory()).not.toBe("legacy-token");
    expect(inMemory().length).toBeGreaterThanOrEqual(43);
    expect(await inCredentialStore()).toBe(inMemory());
    expect(await onDisk()).toBe("");
  });

  test("a credential store that cannot take the token does not stop startup, and regenerate leaves the old token", async () => {
    // Everything but the master token's ref behaves normally (startup writes other secrets too).
    const failingForToken = async (filePath: string, options: Parameters<typeof createCredentialStore>[1]) => {
      const real = await createCredentialStore(filePath, options);
      return {
        ...real,
        setSecret: async (ref: string, secret: string) => {
          if (ref === REMOTE_ACCESS_TOKEN_REF) throw new Error("disk full");
          return real.setSecret(ref, secret);
        },
      };
    };
    const fixture = await createFixture({
      initialState: { settings: { remoteAccess: { token: "in-memory-token" } } },
      dependencies: { createCredentialStore: failingForToken },
    });
    fixtures.push(fixture);
    const tokenNow = () => fixture.runtime.getPayload().appState.settings.remoteAccess.token;
    expect(tokenNow()).toBe("in-memory-token");
    await expect(fixture.runtime.regenerateRemoteToken()).rejects.toThrow("disk full");
    expect(tokenNow()).toBe("in-memory-token");
  });
});
