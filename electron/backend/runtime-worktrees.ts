import path from "node:path";
import { isProviderInboxKind } from "../shared/review-providers.js";
import type { WorkspaceState, AppState } from "../shared/types/state.js";
import { readdir, access, readFile, writeFile, stat, mkdir } from "node:fs/promises";
import { normalizeWorkspace } from "./default-state.js";
import { randomUUID } from "node:crypto";
import { insertWorkspace } from "./workspace-order.js";
import { createWorktreeCleanup, cleanupPathKey } from "./worktree-cleanup.js";
import { createUnmergedWorktrees } from "./unmerged-worktrees.js";
import { InternalMcpError } from "./internal-mcp/errors.js";
import { errorMessage } from "../shared/error-message.js";
import { findWorkspace, markWorkspaceWorked } from "./runtime-utils.js";
import { worktreeBaseSchema } from "./ipc-schemas.js";
import { sharedReviewGitLocks } from "./review-git/locks.js";
import { cloneSandboxHostCommands } from "../shared/sandbox.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeWorktreesLate {
  readonly stopAutomationRuns: (workspaceId: string) => Promise<void>;
  readonly reportAutomationError: (workspaceId: string, error: unknown) => void;
  readonly ensureVisibleSession: (workspaceId?: string) => string | null;
  readonly refreshAzure: () => Promise<unknown>;
}

export interface RuntimeWorktreesCtx {
  late: RuntimeWorktreesLate;
  getState: () => AppState;
  sessions: Untyped;
  shared: RuntimeSharedState;
  store: Untyped;
  removeWorkspacesFromDraft: (draft: AppState, removeIds: Set<string>) => void;
  finalizeWorkspaceRemoval: (workspace: Pick<WorkspaceState, "id" | "profileId">) => Promise<void>;
  git: Untyped;
  getWindowProfileId: (windowId: string | undefined) => string | null;
  resolveGitWorkspace: (workspaceId?: string | null, projectId?: string | null, windowId?: string) => WorkspaceState;
  resolveGitRootPath: (workspace: WorkspaceState, rootPath: string) => string | null;
  refreshGit: (
    projectId?: string | null,
    options?: { useCache?: boolean; force?: boolean; rootPath?: string },
  ) => Promise<Untyped>;
  broadcastState: () => void;
  execFileTextImpl: (...args: Untyped[]) => Untyped;
  assertWorkspaceInViewerProfile: (workspaceId: string, windowId: string | undefined) => void;
  getViewerActiveWorkspaceId: (viewerId: string | undefined) => string;
  mirrorRemoteViewerWorkspace: (viewerId: string | undefined, workspaceId: string) => void;
  getPayload: ReturnType<typeof createRuntimePayload>["getPayload"];
}

export function createRuntimeWorktrees(ctx: RuntimeWorktreesCtx) {
  const {
    late,
    getState,
    sessions,
    shared,
    store,
    removeWorkspacesFromDraft,
    finalizeWorkspaceRemoval,
    git,
    getWindowProfileId,
    resolveGitWorkspace,
    resolveGitRootPath,
    refreshGit,
    broadcastState,
    execFileTextImpl,
    assertWorkspaceInViewerProfile,
    getViewerActiveWorkspaceId,
    mirrorRemoteViewerWorkspace,
    getPayload,
  } = ctx;
  const nativeWorkspaceOperations = new Map<string, Promise<unknown>>();
  function withNativeWorkspaceLock<T>(workspaceId: string, operation: () => Promise<T>): Promise<T> {
    const previous = nativeWorkspaceOperations.get(workspaceId) || Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    nativeWorkspaceOperations.set(workspaceId, current);
    void current.then(
      () => {
        if (nativeWorkspaceOperations.get(workspaceId) === current) nativeWorkspaceOperations.delete(workspaceId);
      },
      () => {
        if (nativeWorkspaceOperations.get(workspaceId) === current) nativeWorkspaceOperations.delete(workspaceId);
      },
    );
    return current;
  }
  let worktreeMutationQueue = Promise.resolve();
  function withWorktreeMutationLock<T>(operation: () => Promise<T>): Promise<T> {
    const current = worktreeMutationQueue.then(operation, operation);
    worktreeMutationQueue = current.then(
      () => undefined,
      () => undefined,
    );
    return current;
  }
  function worktreeIdentity(profileId: string | undefined, cwd: string): string {
    const normalizedCwd = path.resolve(cwd).replace(/\\/g, "/");
    return JSON.stringify([
      profileId || "default",
      process.platform === "win32" ? normalizedCwd.toLowerCase() : normalizedCwd,
    ]);
  }
  async function syncWorktrees() {
    return withWorktreeMutationLock(syncWorktreesImpl);
  }
  async function syncWorktreesImpl() {
    const state = getState();
    const parents = state.workspaces.filter(
      (workspace) =>
        !(workspace.notes || "").startsWith("Worktree of ") &&
        !isProviderInboxKind(workspace.kind) &&
        workspace.kind !== "automation" &&
        workspace.review?.provider !== "azure-devops",
    );
    const worktrees = state.workspaces.filter((w) => (w.notes || "").startsWith("Worktree of "));

    const toAdd: WorkspaceState[] = [];
    // Full descriptors, not ids: the removal event needs the workspace's
    // effective profile, which is unresolvable once the mutation has dropped it
    // from state.
    const toRemove: WorkspaceState[] = [];
    const toRepair: Array<{ id: string; profileId: string }> = [];

    // 6a: pre-build lookup indexes to avoid O(n²) find/some inside the scan loop.
    const worktreesByIdentity = new Map<string, WorkspaceState[]>();
    for (const wt of worktrees) {
      if (!wt.cwd) continue;
      const identity = worktreeIdentity(wt.profileId, wt.cwd);
      const entries = worktreesByIdentity.get(identity) || [];
      entries.push(wt);
      worktreesByIdentity.set(identity, entries);
    }
    const duplicateToCanonical = new Map<string, string>();
    const duplicateIdsToRemove = new Set<string>();
    const activeWorkspaceIds = new Set([
      state.activeWorkspaceId,
      ...(state.windowSlots || []).map((slot) => slot.activeWorkspaceId),
    ]);
    for (const entries of worktreesByIdentity.values()) {
      if (entries.length < 2) continue;
      const hasLiveSession = entries.some((workspace) =>
        [...sessions.sessions.values()].some((session) => session.workspaceId === workspace.id),
      );
      if (hasLiveSession) continue;
      const ordered = [...entries].sort((a, b) => {
        const score = (workspace: WorkspaceState) =>
          (activeWorkspaceIds.has(workspace.id) ? 4 : 0) +
          (workspace.starred ? 2 : 0) +
          (Date.parse(workspace.lastWorkedAt || "") || 0) / 1_000_000_000_000;
        return score(b) - score(a);
      });
      const canonical = ordered[0];
      for (const duplicate of ordered.slice(1)) {
        duplicateToCanonical.set(duplicate.id, canonical.id);
        duplicateIdsToRemove.add(duplicate.id);
      }
    }
    const ownedWorktreeCwds = new Set<string>();
    for (const ws of state.workspaces) {
      if ((ws.kind === "task" || ws.kind === "automation") && ws.cwd)
        ownedWorktreeCwds.add(worktreeIdentity(ws.profileId, ws.cwd));
    }
    const toAddKeySet = new Set<string>();

    // Each parent is an independent observer of its own treeDir on disk.
    // When two profiles both have a workspace at the same cwd, both scan the
    // same directory and each gets its own worktree entries — profiles do
    // not compete for ownership of on-disk worktrees.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const treeDirsScanned = new Map<string, any[]>();
    for (const parent of parents) {
      if (!parent.cwd) continue;
      const treeDir = path.join(parent.cwd, ".strideterm", "tree");
      let entries = treeDirsScanned.get(treeDir);
      if (entries === undefined) {
        try {
          entries = (await readdir(treeDir, { withFileTypes: true })) as unknown as typeof entries;
        } catch {
          entries = [];
        }
        treeDirsScanned.set(treeDir, entries || []);
      }
      const parentProfileId = parent.profileId || "default";
      for (const entry of entries || []) {
        if (!entry.isDirectory()) continue;
        const treePath = path.join(treeDir, entry.name);
        if (shared.pendingWorktreeDeletions.has(path.resolve(treePath))) continue;
        const existing = worktreesByIdentity.get(worktreeIdentity(parentProfileId, treePath))?.[0];
        if (existing) {
          // Repair profileId if it drifted from parent
          if ((existing.profileId || "default") !== parentProfileId) {
            toRepair.push({ id: existing.id, profileId: parentProfileId });
          }
          continue;
        }
        const toAddKey = worktreeIdentity(parentProfileId, treePath);
        if (toAddKeySet.has(toAddKey)) continue;
        // Task and automation entries already represent their owned worktrees.
        if (ownedWorktreeCwds.has(toAddKey)) continue;
        toAddKeySet.add(toAddKey);
        toAdd.push(
          normalizeWorkspace({
            id: `workspace-${randomUUID()}`,
            name: `${parent.name} / ${entry.name}`,
            icon: parent.icon,
            color: parent.color,
            kind: parent.kind,
            source: parent.source,
            pluginId: parent.pluginId,
            profileId: parent.profileId,
            cwd: treePath,
            notes: `Worktree of ${parent.name}`,
            activePanelId: "",
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            panels: parent.panels.map((p: any) => ({
              ...p,
              id: `panel-${randomUUID()}`,
            })),
          }),
        );
      }
    }

    // Remove worktrees whose directories no longer exist on disk
    for (const wt of worktrees) {
      if (!wt.cwd) continue;
      try {
        await access(wt.cwd);
      } catch {
        toRemove.push(wt);
      }
    }

    if (toAdd.length === 0 && toRemove.length === 0 && toRepair.length === 0 && duplicateIdsToRemove.size === 0)
      return false;

    await store.mutate((draft: AppState) => {
      const duplicateSessionIds = new Map<string, string>();
      for (const duplicate of worktreesByIdentity.values()) {
        if (duplicate.length < 2 || !duplicate.some((workspace) => duplicateIdsToRemove.has(workspace.id))) continue;
        const canonicalId = duplicate.find((workspace) => !duplicateIdsToRemove.has(workspace.id))?.id;
        if (!canonicalId) continue;
        const canonical = draft.workspaces.find((workspace) => workspace.id === canonicalId);
        if (!canonical) continue;
        for (const workspace of duplicate.filter((candidate) => candidate.id !== canonicalId)) {
          if (workspace.starred) canonical.starred = true;
          if ((Date.parse(workspace.lastWorkedAt || "") || 0) > (Date.parse(canonical.lastWorkedAt || "") || 0)) {
            canonical.lastWorkedAt = workspace.lastWorkedAt;
          }
          const panelSignature = (panel: WorkspaceState["panels"][number]) => JSON.stringify({ ...panel, id: "" });
          const panelIds = new Set(canonical.panels.map((panel) => panel.id));
          const panelBySignature = new Map(canonical.panels.map((panel) => [panelSignature(panel), panel]));
          for (const panel of workspace.panels) {
            const signature = panelSignature(panel);
            const matchingPanel = panelBySignature.get(signature);
            if (matchingPanel) {
              duplicateSessionIds.set(`${workspace.id}:${panel.id}`, `${canonical.id}:${matchingPanel.id}`);
              continue;
            }
            const retainedPanel = panelIds.has(panel.id)
              ? { ...structuredClone(panel), id: `panel-${randomUUID()}` }
              : structuredClone(panel);
            canonical.panels.push(retainedPanel);
            panelIds.add(retainedPanel.id);
            panelBySignature.set(signature, retainedPanel);
            duplicateSessionIds.set(`${workspace.id}:${panel.id}`, `${canonical.id}:${retainedPanel.id}`);
          }
        }
      }
      for (const workspace of draft.workspaces) {
        const remap = (parentId: string) => duplicateToCanonical.get(parentId) || parentId;
        if (workspace.task?.parentWorkspaceId)
          workspace.task.parentWorkspaceId = remap(workspace.task.parentWorkspaceId);
        if (workspace.review?.parentWorkspaceId)
          workspace.review.parentWorkspaceId = remap(workspace.review.parentWorkspaceId);
        if (workspace.quickfix?.parentWorkspaceId)
          workspace.quickfix.parentWorkspaceId = remap(workspace.quickfix.parentWorkspaceId);
      }
      for (const slot of draft.windowSlots || []) {
        slot.activeWorkspaceId = duplicateToCanonical.get(slot.activeWorkspaceId) || slot.activeWorkspaceId;
      }
      draft.activeWorkspaceId = duplicateToCanonical.get(draft.activeWorkspaceId) || draft.activeWorkspaceId;
      for (const profile of draft.profiles) {
        if (profile.lastActiveWorkspaceId) {
          profile.lastActiveWorkspaceId =
            duplicateToCanonical.get(profile.lastActiveWorkspaceId) || profile.lastActiveWorkspaceId;
        }
        if (profile.lastActiveSessionId) {
          profile.lastActiveSessionId =
            duplicateSessionIds.get(profile.lastActiveSessionId) || profile.lastActiveSessionId;
          for (const [duplicateId, canonicalId] of duplicateToCanonical) {
            if (profile.lastActiveSessionId.startsWith(`${duplicateId}:`)) {
              profile.lastActiveSessionId = `${canonicalId}:${profile.lastActiveSessionId.slice(duplicateId.length + 1)}`;
              break;
            }
          }
        }
        if (profile.workspaceGrid) {
          profile.workspaceGrid.cellWorkspaceIds = profile.workspaceGrid.cellWorkspaceIds.map((id) =>
            id ? duplicateToCanonical.get(id) || id : null,
          );
        }
      }
      if (draft.workspaceGrid) {
        draft.workspaceGrid.cellWorkspaceIds = draft.workspaceGrid.cellWorkspaceIds.map((id) =>
          id ? duplicateToCanonical.get(id) || id : null,
        );
      }
      removeWorkspacesFromDraft(draft, new Set([...toRemove.map((wt) => wt.id), ...duplicateIdsToRemove]));
      for (const repair of toRepair) {
        const ws = draft.workspaces.find((w) => w.id === repair.id);
        if (ws) ws.profileId = repair.profileId;
      }
      for (const workspace of toAdd) {
        insertWorkspace(draft.workspaces, workspace);
      }
    });
    const removedIds = new Set([...toRemove.map((workspace) => workspace.id), ...duplicateIdsToRemove]);
    const affectedAutomations = getState().workspaces.filter(
      (workspace) => workspace.kind === "automation" && removedIds.has(workspace.automation?.parentWorkspaceId || ""),
    );
    for (const workspace of affectedAutomations)
      await late.stopAutomationRuns(workspace.id).catch((error) => late.reportAutomationError(workspace.id, error));
    if (affectedAutomations.length)
      await shared.automationScheduler.refresh().catch((error) => late.reportAutomationError("scheduler", error));
    // Previously this cleared only the replay buffer, leaving the removed
    // worktree's sessions, timers and attention alerts behind — a lifecycle
    // that silently diverged from direct deletion and orphan pruning. Fire-and-
    // forget, matching this function's existing non-awaiting behavior.
    for (const workspace of toRemove) {
      void finalizeWorkspaceRemoval(workspace);
    }
    for (const workspace of worktrees) {
      if (duplicateIdsToRemove.has(workspace.id)) void finalizeWorkspaceRemoval(workspace);
    }

    return true;
  }
  // --- Extracted handler groups ---
  const worktreeCleanup = createWorktreeCleanup({
    git,
    pending: shared.pendingWorktreeDeletions,
    resolve(workspaceId, windowId, rootPath) {
      if (!getWindowProfileId(windowId)) throw new Error("Missing workspace window.");
      const workspace = resolveGitWorkspace(workspaceId, undefined, windowId);
      const root = resolveGitRootPath(workspace, rootPath || "");
      if (root === null) throw new Error("Invalid Git root.");
      return { root: root || workspace.cwd, profileId: workspace.profileId || "default" };
    },
    blocked(cwd, profileId) {
      if (shared.pendingWorktreeDeletions.has(path.resolve(cwd))) return "Cleanup in progress";
      const state = getState();
      const key = cleanupPathKey(cwd);
      const inside = (dir?: string) => {
        if (!dir) return false;
        const candidate = cleanupPathKey(dir);
        return candidate === key || candidate.startsWith(key + "/");
      };
      for (const ws of state.workspaces) {
        if (
          ws.panels.some(
            (panel) => sessions.hasSession(ws.id + ":" + panel.id) && (inside(panel.cwd) || inside(ws.cwd)),
          )
        )
          return "Running terminal";
        if (!inside(ws.cwd) && !ws.gitRoots?.some(inside)) continue;
        if (
          (ws.profileId || "default") !== profileId ||
          !ws.notes?.startsWith("Worktree of ") ||
          ws.task ||
          ws.review ||
          ws.kind === "automation" ||
          cleanupPathKey(ws.cwd) !== key
        )
          return "Protected workspace";
        if (
          state.activeWorkspaceId === ws.id ||
          state.workspaceGrid?.cellWorkspaceIds.includes(ws.id) ||
          state.windowSlots.some(
            (slot) => slot.activeWorkspaceId === ws.id || slot.workspaceGrid?.cellWorkspaceIds.includes(ws.id),
          ) ||
          [...shared._remoteClientRegistries].some((registry) => registry.isWorkspaceVisible(ws.id))
        )
          return "Active workspace";
      }
      return "";
    },
    async refresh(workspaceId) {
      try {
        await syncWorktrees();
        await refreshGit(workspaceId);
        broadcastState();
      } catch (error) {
        log.warn("Worktree cleanup refresh failed", { err: (error as Error).message });
      }
    },
  });
  const unmergedWorktrees = createUnmergedWorktrees({ git, getState, resolveProfileId: getWindowProfileId });
  /**
   * Compute the on-disk path a `.strideterm/tree/` worktree for
   * `branchOrName` would live at under `repoPath`. Pure — no disk access.
   * Shared by ensureWorktree and any caller that needs to know the path
   * before (or without) actually creating the worktree (e.g. the Telegram
   * start-task dispatch, which only needs it to show the user a preview).
   */
  function worktreeTreePath(repoPath: string, branchOrName: string): string {
    return path.join(repoPath, ".strideterm", "tree", branchOrName.replace(/\//g, "-"));
  }
  function resolveWorktreeRepoPath(project: { cwd?: string; gitRoots?: string[] }, rootPath?: string): string {
    const gitRoots = Array.isArray(project.gitRoots) ? project.gitRoots.filter(Boolean) : [];
    if (!rootPath) {
      if (gitRoots.length >= 2)
        throw new Error("Multi-repo workspace requires a repository to be selected for the worktree.");
      return project.cwd || "";
    }
    // A branch preview may outlive a workspace edit. Always use a stored
    // path, even if the workspace now has just one repository.
    const selected = path.resolve(rootPath);
    const root = [project.cwd, ...gitRoots].find((item) => item && path.resolve(item) === selected);
    if (!root) throw new Error(`Selected repository ${rootPath} is not part of this workspace.`);
    return root;
  }
  /**
   * Create a git worktree for `branchOrName` under `repoPath`'s
   * `.strideterm/tree/` directory: ensure `.strideterm/` is gitignored,
   * create the parent directory, then `git worktree add`. Returns the
   * worktree's path.
   *
   * createWorktree and createTaskWorkspace had drifted on failure handling
   * before this extraction — createTaskWorkspace retries against an
   * existing branch and rewrites "not a git repository" into a task-dialog
   * hint, createWorktree does neither. `richErrorHandling` keeps those two
   * task-only behaviors opt-in. Every other git failure, on both paths,
   * becomes an Error carrying git's stderr so the New worktree dialog can
   * display the process failure across IPC.
   */
  async function ensureWorktree(
    repoPath: string,
    branchOrName: string,
    {
      richErrorHandling = false,
      baseCommit,
      requireNewBranch = false,
    }: {
      richErrorHandling?: boolean;
      /** Start the new branch at this commit instead of the repo's current HEAD. */
      baseCommit?: string;
      /** Never attach an existing branch or directory: a clash is a `checkout_conflict`. */
      requireNewBranch?: boolean;
    } = {},
  ): Promise<string> {
    const treePath = worktreeTreePath(repoPath, branchOrName);

    // Ensure .strideterm/ in .gitignore (inside the chosen repo)
    const gitignorePath = path.join(repoPath, ".gitignore");
    let gitignoreContent = "";
    try {
      gitignoreContent = await readFile(gitignorePath, "utf-8");
    } catch {}
    if (!gitignoreContent.split(/\r?\n/).some((line) => line.trim() === ".strideterm/")) {
      const separator = gitignoreContent.length && !gitignoreContent.endsWith("\n") ? "\n" : "";
      await writeFile(gitignorePath, gitignoreContent + separator + ".strideterm/\n", "utf-8");
    }

    if (requireNewBranch) {
      // worktreeTreePath folds "/" into "-", so two different branches can name one directory.
      const taken = await stat(treePath).then(
        () => true,
        () => false,
      );
      if (taken) {
        throw new InternalMcpError("checkout_conflict", `The worktree path ${treePath} already exists.`);
      }
    }

    // Ensure directory exists for worktree
    await mkdir(path.dirname(treePath), { recursive: true });

    try {
      // git worktree add — run inside the chosen repo root, not the workspace parent
      await execFileTextImpl(
        "git",
        ["worktree", "add", treePath, "-b", branchOrName, ...(baseCommit ? [baseCommit] : [])],
        { cwd: repoPath },
      );
    } catch (err) {
      const stderr = errorMessage(err, "");
      if (requireNewBranch && /already exists|already checked out|is not empty|already registered/iu.test(stderr)) {
        throw new InternalMcpError("checkout_conflict", `Failed to create git worktree: ${stderr}`, { cause: err });
      }
      if (richErrorHandling && !requireNewBranch && stderr.includes("already exists")) {
        await execFileTextImpl("git", ["worktree", "add", treePath, branchOrName], { cwd: repoPath });
      } else if (richErrorHandling && stderr.includes("not a git repository")) {
        // Most common user mistake — surface a clear, actionable message.
        throw new Error(
          `"${repoPath}" is not a git repository. Initialize with \`git init\` there, or disable "Use git worktree" in the task dialog.`,
          { cause: err },
        );
      } else {
        throw new Error(`Failed to create git worktree: ${stderr || "unknown error"}`, { cause: err });
      }
    }
    return treePath;
  }

  return {
    syncWorktrees,
    worktreeTreePath,
    ensureWorktree,
    resolveWorktreeRepoPath,
    withWorktreeMutationLock,
    withNativeWorkspaceLock,
    api: {
      gitWorktreeCleanupPlan: worktreeCleanup.plan,
      gitWorktreeCleanup: worktreeCleanup.execute,
      gitUnmergedWorktrees: unmergedWorktrees.read,
      /**
       * Re-scan parent workspaces for new/removed `.strideterm/tree/*` worktrees
       * and reconcile workspace state. Normally called from the git poll timer;
       * exposed so tests can drive the reconciliation deterministically instead
       * of racing `vi.advanceTimersByTimeAsync` against real fs I/O.
       */
      syncWorktrees: async (): Promise<void> => {
        await syncWorktrees();
      },
      async createWorktree(
        {
          workspaceId,
          projectId,
          name,
          rootPath,
          baseCommit,
          baseRef,
        }: {
          workspaceId?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: IPC payload, typed migration pending
          projectId: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: IPC payload, typed migration pending
          name: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: IPC payload, typed migration pending
          rootPath?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: IPC payload, typed migration pending
          baseCommit?: string;
          baseRef?: string;
        },
        windowId?: string,
      ) {
        const targetWorkspaceId = workspaceId || projectId;
        try {
          // Same character set createTaskWorkspace accepts. `/` is safe on disk:
          // worktreeTreePath folds it into `-`, so the folder stays one level
          // under .strideterm/tree/. Anything else git refuses (`feature/`,
          // `a..b`) comes back as git's own message via ensureWorktree.
          if (!name || !/^[a-zA-Z0-9._/-]+$/.test(name)) {
            throw new Error(
              "Worktree name must contain only alphanumeric characters, dots, hyphens, slashes, or underscores.",
            );
          }
          const project = findWorkspace(getState(), targetWorkspaceId);
          if (!project?.cwd) throw new Error("Workspace has no working directory");
          // Refuse upfront if the parent lives in a profile the caller's window
          // isn't bound to — a remote/mobile client must not be able to spawn
          // a worktree on disk in another profile just by passing its ID.
          assertWorkspaceInViewerProfile(targetWorkspaceId, windowId);

          const repoPath = resolveWorktreeRepoPath(project, rootPath);

          const newProject = await withWorktreeMutationLock(async () => {
            const liveProject = findWorkspace(getState(), targetWorkspaceId);
            if (!liveProject?.cwd || liveProject.profileId !== project.profileId || liveProject.cwd !== project.cwd) {
              throw new Error("Workspace changed while worktree creation was waiting.");
            }
            assertWorkspaceInViewerProfile(targetWorkspaceId, windowId);
            resolveWorktreeRepoPath(liveProject, repoPath);
            const auditStartedAt = Date.now();
            let treePath: string;
            try {
              // The remote transport also calls this method directly.
              if (!worktreeBaseSchema.safeParse({ baseRef, baseCommit }).success)
                throw new Error("Invalid starting branch or commit.");
              treePath = await sharedReviewGitLocks.withWorktree(repoPath, async () => {
                if (!baseRef || !baseCommit) return ensureWorktree(repoPath, name);
                // Verify the exact ref, then pass the immutable commit to git even if the ref moves again.
                const tip = await execFileTextImpl("git", ["show-ref", "--verify", "--hash", baseRef], {
                  cwd: repoPath,
                }).catch(() => null);
                if (tip?.stdout.trim() !== baseCommit.toLowerCase()) {
                  throw new Error("The starting branch changed or was removed. Refresh the branch list and try again.");
                }
                return ensureWorktree(repoPath, name, { baseCommit, requireNewBranch: true });
              });
              git._logGitAudit({
                type: "create-worktree",
                connection: null,
                success: true,
                durationMs: Date.now() - auditStartedAt,
                workspaceId: targetWorkspaceId,
                remoteUrl: "",
                extra: { rootPath: repoPath, branch: name, worktreePath: treePath },
              });
            } catch (error) {
              git._logGitAudit({
                type: "create-worktree",
                connection: null,
                success: false,
                durationMs: Date.now() - auditStartedAt,
                errorMessage: errorMessage(error, "Failed to create git worktree."),
                workspaceId: targetWorkspaceId,
                remoteUrl: "",
                extra: { rootPath: repoPath, branch: name },
              });
              throw error;
            }
            log.info("createWorktree: worktree created", { workspaceId: targetWorkspaceId, branch: name, treePath });

            const newProject = normalizeWorkspace({
              id: `workspace-${randomUUID()}`,
              name: `${liveProject.name} / ${name}`,
              icon: liveProject.icon,
              color: liveProject.color,
              kind: liveProject.kind,
              source: liveProject.source,
              pluginId: liveProject.pluginId,
              internalMcpEnabled: liveProject.internalMcpEnabled === true,
              sshMcpEnabled: liveProject.sshMcpEnabled === true,
              sandboxEnabled: liveProject.sandboxEnabled === true,
              sandboxAllowedDomains: liveProject.sandboxAllowedDomains ?? [],
              sandboxBlockedDomains: liveProject.sandboxBlockedDomains ?? [],
              sandboxKeychainRead: liveProject.sandboxKeychainRead === true,
              sandboxHostCommands: cloneSandboxHostCommands(liveProject.sandboxHostCommands),
              profileId: liveProject.profileId,
              connectionId: liveProject.connectionId || "",
              cwd: treePath,
              notes: `Worktree of ${liveProject.name}`,
              activePanelId: "",
              panels:
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: project is server state JSON, typed migration pending
                (liveProject as any).panels?.map((p: any) => ({
                  ...p,
                  id: `panel-${randomUUID()}`,
                  sshMcpEnabled: false,
                })) || [],
            });

            await store.mutate((draft: AppState) => {
              insertWorkspace(draft.workspaces, newProject, getViewerActiveWorkspaceId(windowId));
              draft.activeWorkspaceId = newProject.id;
              markWorkspaceWorked(draft, newProject.id);
              if (windowId) {
                const slot = (draft.windowSlots || []).find((s) => s.id === windowId);
                if (slot) slot.activeWorkspaceId = newProject.id;
              }
            });
            return newProject;
          });
          // Remote viewer: show the new worktree in the caller's remote context.
          mirrorRemoteViewerWorkspace(windowId, newProject.id);

          sessions.syncWithState(getState());
          await refreshGit(newProject.id);
          late.ensureVisibleSession();
          broadcastState();
          late.refreshAzure().catch((err: unknown) => {
            log.warn("createWorktree: refreshAzure failed", { err: (err as Error)?.message });
          });
          return getPayload();
        } catch (err) {
          // The dialog shows this to the user, but it is also the only trace of
          // a failed create in strideterm.log — before this, nothing recorded it.
          const message = (err as Error)?.message || String(err);
          log.warn("createWorktree: failed", { workspaceId: targetWorkspaceId, name, rootPath, err: message });
          throw err;
        }
      },
      previewWorktreePath(
        {
          workspaceId,
          projectId,
          name,
          rootPath,
        }: { workspaceId?: string; projectId?: string; name: string; rootPath?: string },
        windowId?: string,
      ) {
        if (name && !/^[a-zA-Z0-9._/-]+$/.test(name)) {
          throw new Error(
            "Worktree name must contain only alphanumeric characters, dots, hyphens, slashes, or underscores.",
          );
        }
        const targetWorkspaceId = workspaceId || projectId;
        if (!targetWorkspaceId) throw new Error("Workspace not found");
        const project = findWorkspace(getState(), targetWorkspaceId);
        if (!project?.cwd) throw new Error("Workspace has no working directory");
        assertWorkspaceInViewerProfile(targetWorkspaceId, windowId);
        const repoPath = resolveWorktreeRepoPath(project, rootPath);
        return worktreeTreePath(repoPath, name);
      },
    },
  };
}
