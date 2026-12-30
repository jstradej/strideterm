import { expandWorkspaceHome } from "./workspace-path.js";
import path from "node:path";
import { assertProfileExists, assertContainedPath } from "./runtime-context.js";
import { realpath, lstat, readdir, access, mkdir, rm, rename, cp } from "node:fs/promises";
import os from "node:os";
import { NativeWorkspaceError, nativeWorkspaceFs } from "./native-workspace-errors.js";
import { parseRemoteViewerId } from "./viewer-id.js";
import { randomUUID } from "node:crypto";
import { findWorkspace, markWorkspaceWorked, preserveWorkspaceTimestamps } from "./runtime-utils.js";
import type { AppState } from "../shared/types/state.js";
import { normalizeWorkspace } from "./default-state.js";
import { insertWorkspace } from "./workspace-order.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

const WINDOWS_RESERVED_DIRECTORY_NAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);
export function isValidNativeDirectoryName(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= 128 &&
    !value.includes("\\") &&
    !value.includes("/") &&
    !value.includes("\0") &&
    !value.includes(":") &&
    value !== "." &&
    value !== ".." &&
    !/[. ]$/.test(value) &&
    !WINDOWS_RESERVED_DIRECTORY_NAMES.has(value.split(".", 1)[0].toLowerCase())
  );
}
function assertNativePath(input: string): string {
  const value = expandWorkspaceHome(input);
  if (
    !value ||
    value.includes("\0") ||
    !path.isAbsolute(value) ||
    /^[a-zA-Z]:[^\\/]/.test(value) ||
    value.startsWith("\\\\.\\")
  ) {
    throw new Error("Invalid absolute path");
  }
  return path.resolve(value);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
import type { createRuntimeWorkspaceRemoval } from "./runtime-workspace-removal.js";

export interface RuntimeNativeWorkspacesLate {
  readonly syncSessionSignalsWithState: () => void;
}

export interface RuntimeNativeWorkspacesCtx {
  saveWorkspace: (
    workspace: Untyped,
    windowId?: string,
    options?: { mobileCreation?: { profileId: string; directoryChecked?: boolean } },
  ) => Promise<unknown>;
  deleteWorkspace: ReturnType<typeof createRuntimeWorkspaceRemoval>["api"]["deleteWorkspace"];
  late: RuntimeNativeWorkspacesLate;
  getState: () => AppState;
  assertMobileWorkspaceProfile: (state: AppState, profileId: string, viewerId?: string) => void;
  userDataPath: string;
  store: Untyped;
  getViewerActiveWorkspaceId: (viewerId: string | undefined) => string;
  sessions: Untyped;
  broadcastState: () => void;
  syncTreeDirWatchers: () => void;
  withNativeWorkspaceLock: <T>(workspaceId: string, operation: () => Promise<T>) => Promise<T>;
  refreshGit: (
    projectId?: string | null,
    options?: { useCache?: boolean; force?: boolean; rootPath?: string },
  ) => Promise<Untyped>;
  findActiveCompanionSource: (state: Untyped, sourceWorkspaceId: string, sourcePanelId?: string) => Untyped;
}

/** The folders a file-manager caller may read, taken from the workspaces its profile can see. */
export function createAllowedRootsResolver(getState: () => AppState) {
  return (callerProfileId?: string) => {
    const roots: string[] = [];
    for (const ws of getState().workspaces || []) {
      if (callerProfileId && (ws.profileId || "default") !== callerProfileId) continue;
      if (ws.cwd) roots.push(ws.cwd);
      if (Array.isArray(ws.gitRoots)) roots.push(...ws.gitRoots.filter(Boolean));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const review = (ws as any).review?.checkout?.rootPath;
      if (review) roots.push(review);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const quickfix = (ws as any).quickfix?.rootPath;
      if (quickfix) roots.push(quickfix);
    }
    return roots;
  };
}

export function createRuntimeNativeWorkspaces(ctx: RuntimeNativeWorkspacesCtx) {
  const {
    late,
    getState,
    assertMobileWorkspaceProfile,
    userDataPath,
    store,
    getViewerActiveWorkspaceId,
    sessions,
    broadcastState,
    syncTreeDirWatchers,
    withNativeWorkspaceLock,
    refreshGit,
    findActiveCompanionSource,
    saveWorkspace,
    deleteWorkspace,
  } = ctx;

  return {
    api: {
      async listWorkspaceDirectories(
        profileId: string,
        requestedPath?: string,
        options: { query?: string; sort?: "nameAsc" | "nameDesc" } = {},
      ) {
        const state = getState();
        assertProfileExists(state, profileId);
        const home = await realpath(os.homedir()).catch(() => path.resolve(os.homedir()));
        let target: string;
        try {
          target = requestedPath ? assertNativePath(requestedPath) : path.resolve(home);
        } catch {
          throw new NativeWorkspaceError("invalid-directory-path");
        }
        const info = await nativeWorkspaceFs(() => lstat(target), "directory-not-found");
        if (!info?.isDirectory() || info.isSymbolicLink()) throw new NativeWorkspaceError("directory-not-found");
        const listedEntries = await nativeWorkspaceFs(
          () => readdir(target, { withFileTypes: true }),
          "directory-not-found",
        );
        const directoryEntries = listedEntries.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink());
        const query = options.query?.toLocaleLowerCase() || "";
        const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
        const matchingEntries = directoryEntries
          .filter((entry) => !query || entry.name.toLocaleLowerCase().includes(query))
          .map((entry) => ({ name: entry.name, path: path.join(target, entry.name) }))
          .sort((a, b) => collator.compare(a.name, b.name) || a.path.localeCompare(b.path));
        if (options.sort === "nameDesc") matchingEntries.reverse();
        const entries = matchingEntries.slice(0, 500);
        const roots: Array<{ name: string; path: string }> = [{ name: "Home", path: home }];
        if (process.platform === "win32") {
          for (let code = 65; code <= 90; code++) {
            const drive = `${String.fromCharCode(code)}:\\`;
            if (
              await access(drive)
                .then(() => true)
                .catch(() => false)
            )
              roots.push({ name: drive, path: drive });
          }
        } else if (!roots.some((root) => root.path === path.parse(target).root)) roots.push({ name: "/", path: "/" });
        const canonicalTemp = await realpath(os.tmpdir()).catch(() => os.tmpdir());
        const shortcutCandidates = [
          { name: "Home", path: home },
          { name: "Temp", path: canonicalTemp },
          { name: "Desktop", path: path.join(home, "Desktop") },
          { name: "Documents", path: path.join(home, "Documents") },
          { name: "Downloads", path: path.join(home, "Downloads") },
        ];
        const shortcuts: Array<{ name: string; path: string }> = [];
        const shortcutPaths = new Set<string>();
        for (const shortcut of shortcutCandidates) {
          const shortcutInfo = await lstat(shortcut.path).catch(() => null);
          if (!shortcutInfo?.isDirectory() || shortcutInfo.isSymbolicLink()) continue;
          const key = path.normalize(shortcut.path);
          if (shortcutPaths.has(key)) continue;
          shortcutPaths.add(key);
          shortcuts.push(shortcut);
        }
        return {
          path: target,
          parentPath: path.dirname(target) === target ? null : path.dirname(target),
          roots,
          shortcuts,
          supportsQuery: true,
          entries,
          truncated: matchingEntries.length > 500,
        };
      },
      async createWorkspaceFromDirectory(profileId: string, cwd: string, name?: string, viewerId?: string) {
        const state = getState();
        assertProfileExists(state, profileId);
        const mobileCreation = parseRemoteViewerId(viewerId) ? { profileId, directoryChecked: true } : undefined;
        if (mobileCreation) assertMobileWorkspaceProfile(state, profileId, viewerId);
        let resolved: string;
        try {
          resolved = assertNativePath(cwd);
        } catch {
          throw new NativeWorkspaceError("invalid-directory-path");
        }
        const info = await nativeWorkspaceFs(() => lstat(resolved), "directory-not-found");
        if (!info?.isDirectory() || info.isSymbolicLink()) throw new NativeWorkspaceError("directory-not-found");
        const panelId = `panel-${randomUUID()}`;
        const workspace = {
          id: `workspace-${randomUUID()}`,
          name: (name || path.basename(resolved) || "Workspace").trim().slice(0, 120),
          icon: "📁",
          color: "#ffa424",
          kind: "terminal",
          source: "manual",
          pluginId: "",
          cwd: resolved,
          profileId,
          notes: "",
          activePanelId: panelId,
          panels: [{ id: panelId, title: "Shell", command: "", shell: true, startup: "" }],
        };
        await saveWorkspace(workspace, viewerId, { mobileCreation });
        const saved = findWorkspace(getState(), workspace.id);
        return {
          workspaceId: workspace.id,
          profileId,
          name: saved?.name || workspace.name,
          path: saved?.cwd || resolved,
        };
      },
      async createWorkspaceDirectory(profileId: string, parentPath: string, name: string) {
        assertProfileExists(getState(), profileId);
        if (!isValidNativeDirectoryName(name)) throw new NativeWorkspaceError("invalid-directory-name");
        let parent: string;
        try {
          parent = assertNativePath(parentPath);
        } catch {
          throw new NativeWorkspaceError("invalid-directory-path");
        }
        const info = await nativeWorkspaceFs(() => lstat(parent), "parent-directory-not-found");
        if (!info?.isDirectory() || info.isSymbolicLink()) throw new NativeWorkspaceError("parent-directory-not-found");
        const target = path.join(parent, name);
        await nativeWorkspaceFs(() => mkdir(target), "parent-directory-not-found", "directory-already-exists");
        return { path: target };
      },
      async listScratchpadWorkspaces(profileId: string) {
        assertProfileExists(getState(), profileId);
        return {
          scratchpads: (getState().scratchpads || []).filter((record) => record.profileId === profileId),
        };
      },
      async createScratchpadWorkspace(profileId: string, viewerId?: string) {
        assertProfileExists(getState(), profileId);
        const root = path.join(userDataPath, "scratchpads");
        await mkdir(root, { recursive: true });
        const dir = path.join(root, randomUUID());
        await mkdir(dir);
        const scratchName = `Scratchpad ${new Date().toISOString().replace(/[:.]/g, "-")}`;
        const workspaceId = `workspace-${randomUUID()}`;
        const panelId = `panel-${randomUUID()}`;
        const record = {
          workspaceId,
          profileId,
          name: scratchName,
          path: dir,
          createdAt: new Date().toISOString(),
        };
        try {
          await store.mutate((draft: AppState) => {
            assertProfileExists(draft, profileId);
            const normalized = normalizeWorkspace({
              id: workspaceId,
              name: scratchName,
              icon: "📁",
              color: "#ffa424",
              kind: "terminal",
              source: "manual",
              pluginId: "",
              cwd: dir,
              profileId,
              notes: "",
              activePanelId: panelId,
              panels: [{ id: panelId, title: "Shell", command: "", shell: true, startup: "" }],
            });
            insertWorkspace(draft.workspaces, normalized, getViewerActiveWorkspaceId(viewerId));
            markWorkspaceWorked(draft, workspaceId);
            draft.scratchpads = [
              ...(draft.scratchpads || []).filter((item) => item.workspaceId !== workspaceId),
              record,
            ];
            if (!draft.activeWorkspaceId) draft.activeWorkspaceId = workspaceId;
          });
        } catch (error) {
          await rm(dir, { recursive: true, force: true }).catch(() => {});
          throw error;
        }
        sessions.syncWithState(getState());
        late.syncSessionSignalsWithState();
        broadcastState();
        syncTreeDirWatchers();
        return record;
      },
      keepScratchpadWorkspace(
        profileId: string,
        workspaceId: string,
        options: { name?: string; parentPath?: string; directoryName?: string } = {},
      ) {
        return withNativeWorkspaceLock(workspaceId, () =>
          this.keepScratchpadWorkspaceUnsafe(profileId, workspaceId, options),
        );
      },
      async keepScratchpadWorkspaceUnsafe(
        profileId: string,
        workspaceId: string,
        options: { name?: string; parentPath?: string; directoryName?: string } = {},
      ) {
        assertProfileExists(getState(), profileId);
        const record = (getState().scratchpads || []).find(
          (item) => item.workspaceId === workspaceId && item.profileId === profileId,
        );
        const workspace = findWorkspace(getState(), workspaceId);
        if (!record || !workspace) throw new Error("Scratchpad not found");
        if ((workspace.profileId || "default") !== profileId) throw new Error("Scratchpad profile mismatch");
        if (path.resolve(record.path) !== path.resolve(workspace.cwd || ""))
          throw new Error("Scratchpad metadata no longer matches workspace");
        if (options.parentPath) {
          if (!isValidNativeDirectoryName(options.directoryName || options.name || record.name))
            throw new Error("Invalid directory name");
          const parent = assertNativePath(options.parentPath);
          const parentInfo = await lstat(parent).catch(() => null);
          if (!parentInfo?.isDirectory() || parentInfo.isSymbolicLink())
            throw new Error("Destination directory not found");
          const destination = path.join(parent, options.directoryName || options.name || record.name);
          const sourceRoot = path.join(userDataPath, "scratchpads");
          assertContainedPath(sourceRoot, record.path);
          const sourceInfo = await lstat(record.path).catch(() => null);
          if (!sourceInfo?.isDirectory() || sourceInfo.isSymbolicLink())
            throw new Error("Scratchpad directory is unsafe");
          const sourceRealRoot = await realpath(sourceRoot);
          const sourceRealPath = await realpath(record.path);
          assertContainedPath(sourceRealRoot, sourceRealPath);
          const sourceToDestination = path.relative(record.path, destination);
          if (sourceToDestination && !sourceToDestination.startsWith("..") && !path.isAbsolute(sourceToDestination)) {
            throw new Error("Destination cannot be inside the scratchpad");
          }
          if (
            await access(destination)
              .then(() => true)
              .catch(() => false)
          )
            throw new Error("Destination already exists");
          await sessions.removeWorkspaceSessions(workspaceId);
          let moveMode: "rename" | "copy" = "rename";
          try {
            await rename(record.path, destination);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
            moveMode = "copy";
            await cp(record.path, destination, {
              recursive: true,
              force: false,
              errorOnExist: true,
              verbatimSymlinks: true,
            });
          }
          const sourceAbsolute = path.resolve(record.path);
          const remap = (value?: string) => {
            if (!value) return value;
            const absolute = path.resolve(value);
            const relative = path.relative(sourceAbsolute, absolute);
            if (!relative) return destination;
            if (!relative.startsWith("..") && !path.isAbsolute(relative)) return path.join(destination, relative);
            return value;
          };
          const updatedWorkspace = {
            ...workspace,
            cwd: destination,
            name: options.name || workspace.name,
            gitRoots: (workspace.gitRoots || []).map((root: string) => remap(root)),
            activeRootPath: remap(workspace.activeRootPath),
            panels: workspace.panels.map((panel: { cwd?: string }) => ({
              ...panel,
              cwd: remap(panel.cwd),
            })),
          };
          try {
            await store.mutate((draft: AppState) => {
              const index = draft.workspaces.findIndex((item) => item.id === workspaceId);
              if (index < 0) throw new Error("Scratchpad workspace disappeared");
              const normalized = normalizeWorkspace(updatedWorkspace);
              preserveWorkspaceTimestamps(normalized, draft.workspaces.at(index));
              draft.workspaces[index] = normalized;
              draft.scratchpads = (draft.scratchpads || []).filter((item) => item.workspaceId !== workspaceId);
            });
          } catch (error) {
            if (moveMode === "rename") await rename(destination, record.path).catch(() => {});
            else await rm(destination, { recursive: true, force: true }).catch(() => {});
            throw error;
          }
          if (moveMode === "copy") {
            try {
              await rm(record.path, { recursive: true, force: false });
            } catch (error) {
              log.warn("scratchpad keep: source cleanup failed after commit", {
                workspaceId,
                source: record.path,
                destination,
                err: (error as Error).message,
              });
            }
          }
          record.path = destination;
          record.name = options.name || workspace.name;
        } else if (options.name && options.name !== workspace.name) {
          await store.mutate((draft: AppState) => {
            const index = draft.workspaces.findIndex((item) => item.id === workspaceId);
            if (index < 0) throw new Error("Scratchpad workspace disappeared");
            const normalized = normalizeWorkspace({ ...workspace, name: options.name });
            preserveWorkspaceTimestamps(normalized, draft.workspaces.at(index));
            draft.workspaces[index] = normalized;
            draft.scratchpads = (draft.scratchpads || []).filter((item) => item.workspaceId !== workspaceId);
          });
          record.name = options.name;
        } else {
          await store.mutate((draft: AppState) => {
            draft.scratchpads = (draft.scratchpads || []).filter((item) => item.workspaceId !== workspaceId);
          });
        }
        sessions.syncWithState(getState());
        late.syncSessionSignalsWithState();
        broadcastState();
        syncTreeDirWatchers();
        void refreshGit(workspaceId).catch(() => {});
        return { workspaceId, profileId, name: record.name, path: record.path };
      },
      discardScratchpadWorkspace(profileId: string, workspaceId: string, confirmed: boolean) {
        return withNativeWorkspaceLock(workspaceId, () =>
          this.discardScratchpadWorkspaceUnsafe(profileId, workspaceId, confirmed),
        );
      },
      async discardScratchpadWorkspaceUnsafe(profileId: string, workspaceId: string, confirmed: boolean) {
        assertProfileExists(getState(), profileId);
        if (!confirmed) throw new Error("Discard requires explicit confirmation");
        const record = (getState().scratchpads || []).find(
          (item) => item.workspaceId === workspaceId && item.profileId === profileId,
        );
        const workspace = findWorkspace(getState(), workspaceId);
        if (!record || !workspace) throw new Error("Scratchpad not found");
        if ((workspace.profileId || "default") !== profileId) throw new Error("Scratchpad profile mismatch");
        const root = path.join(userDataPath, "scratchpads");
        const target = assertContainedPath(root, record.path);
        if (path.resolve(workspace.cwd || "") !== target)
          throw new Error("Scratchpad metadata no longer matches workspace");
        const targetInfo = await lstat(target).catch(() => null);
        if (!targetInfo) {
          await deleteWorkspace(workspaceId, {}, undefined);
          await store.mutate((draft: AppState) => {
            draft.scratchpads = (draft.scratchpads || []).filter((item) => item.workspaceId !== workspaceId);
          });
          return { ok: true, workspaceId, profileId, alreadyAbsent: true };
        }
        if (!targetInfo?.isDirectory() || targetInfo.isSymbolicLink())
          throw new Error("Scratchpad directory is unsafe");
        const realRoot = await realpath(root);
        const realTarget = await realpath(target);
        assertContainedPath(realRoot, realTarget);
        if (findActiveCompanionSource(getState(), workspaceId)) {
          throw new Error("Cannot discard a workspace with an active companion task");
        }
        await sessions.removeWorkspaceSessions(workspaceId);
        await rm(target, { recursive: true, force: false });
        await deleteWorkspace(workspaceId, {}, undefined);
        await store.mutate((draft: AppState) => {
          draft.scratchpads = (draft.scratchpads || []).filter((item) => item.workspaceId !== workspaceId);
        });
        return { ok: true, workspaceId, profileId };
      },
    },
  };
}
