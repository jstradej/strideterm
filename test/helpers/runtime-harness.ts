/**
 * Shared set-up for the `electron/backend/runtime*.test.ts` files: the in-memory store, the fake managers, `createFixture` and
 * the helpers that several of those files use.
 */
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { EventEmitter } from "node:events";
import { afterEach, vi } from "vitest";
import { createRuntime } from "../../electron/backend/runtime.js";
import { createSessionId, normalizeState } from "../../electron/backend/default-state.js";
import net from "node:net";
import { OPERATION_FINISHED_CHANNEL, type OperationFinished } from "../../electron/shared/operation-events.js";
import type { AppState, WorkspaceState } from "../../electron/shared/types/state.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createMemoryStore(initialState?: any) {
  let state = normalizeState(initialState);
  let pending = Promise.resolve();
  let saveCalls = 0;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function enqueue(operation: any) {
    const next = pending.then(operation, operation);
    pending = next.catch(() => {});
    return next;
  }

  return {
    getState() {
      return state;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async replace(nextState: any) {
      return enqueue(async () => {
        state = normalizeState(nextState, { seedRestoreIdsFromSlots: false });
        return state;
      });
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async mutate(labelOrMutator: any, maybeMutator?: any) {
      // Mirrors store.ts's real mutate(mutator) / mutate(label, mutator)
      // overload — some callers (e.g. mobile-device-store.ts's mutateDevices)
      // pass an operation label as the first argument.
      const mutator = typeof labelOrMutator === "string" ? maybeMutator : labelOrMutator;
      return enqueue(async () => {
        const draft = structuredClone(state);
        const result = await mutator(draft);
        state = normalizeState(result || draft, { seedRestoreIdsFromSlots: false });
        return state;
      });
    },
    async save() {
      return enqueue(async () => {
        saveCalls += 1;
        return state;
      });
    },
    async flush() {
      await pending;
    },
    get saveCalls() {
      return saveCalls;
    },
  };
}

export class FakeSessionManager extends EventEmitter {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare sessions: Map<any, any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare syncedStates: any[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare removedProjects: any[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare closedSessions: any[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare resizeCalls: any[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare writeCalls: any[];
  declare sequenceCalls: Array<{ sessionId: string; steps: Array<{ data: string; pauseAfterMs?: number }> }>;
  declare stopped: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare getSessionEnv: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare getSessionLaunch: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare isBracketedPasteEnabled: any;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor({ getSessionEnv, getSessionLaunch, isBracketedPasteEnabled }: any = {}) {
    super();
    this.sessions = new Map();
    this.syncedStates = [];
    this.removedProjects = [];
    this.closedSessions = [];
    this.resizeCalls = [];
    this.writeCalls = [];
    this.sequenceCalls = [];
    this.stopped = false;
    this.getSessionEnv = typeof getSessionEnv === "function" ? getSessionEnv : null;
    this.getSessionLaunch = typeof getSessionLaunch === "function" ? getSessionLaunch : null;
    this.isBracketedPasteEnabled = typeof isBracketedPasteEnabled === "function" ? isBracketedPasteEnabled : null;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getWorkspace(state: any, projectId = state.activeProjectId) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const project = state.projects.find((item: any) => item.id === projectId) || null;
    if (!project) {
      return null;
    }

    return {
      project,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessions: project.panels.map((panel: any) => ({
        sessionId: createSessionId(project.id, panel.id),
        panelId: panel.id,
        title: panel.title,
        command: panel.command,
        launch: panel.launch,
        startup: panel.startup,
        status: this.sessions.get(createSessionId(project.id, panel.id))?.status || "idle",
      })),
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  resolveDefaultSessionId(state: any, projectId = state.activeProjectId) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const project = state.projects.find((item: any) => item.id === projectId) || null;
    if (!project) {
      return null;
    }

    const activePanelId = project.activePanelId || project.panels[0]?.id || null;
    return activePanelId ? createSessionId(project.id, activePanelId) : null;
  }

  // Match the real SessionManager.ensureSession signature: async, returns
  // Promise<session | null>. Production callers chain `.catch()` on the result.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async ensureSession(state: any, sessionId: any) {
    const [projectId, panelId] = String(sessionId).split(":");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const project = state.projects.find((item: any) => item.id === projectId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const panel = project?.panels.find((item: any) => item.id === panelId);
    if (!project || !panel) {
      return null;
    }

    const session = {
      id: sessionId,
      projectId,
      panelId,
      title: panel.title,
      command: panel.command,
      status: "running",
    };
    this.sessions.set(sessionId, session);
    return session;
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  async restartSession(getState: () => AppState, sessionId: string) {
    this.sessions.delete(sessionId);
    this.emit("terminal:exit", { sessionId, exitCode: 0, intentional: true });
    return this.ensureSession(getState(), sessionId);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  removeSession(sessionId: any) {
    this.closedSessions.push(sessionId);
    this.sessions.delete(sessionId);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  removeWorkspaceSessions(workspaceId: any) {
    this.removedProjects.push(workspaceId);
    for (const sessionId of [...this.sessions.keys()]) {
      if (sessionId.startsWith(`${workspaceId}:`)) {
        this.sessions.delete(sessionId);
      }
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  resizeSession(sessionId: any, cols: any, rows: any) {
    this.resizeCalls.push({ sessionId, cols, rows });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  writeToSession(sessionId: any, data: any) {
    this.writeCalls.push({ sessionId, data });
  }

  submitToSession(sessionId: string, text: string) {
    this.writeCalls.push({ sessionId, data: text });
  }

  writeSequenceToSession(sessionId: string, steps: Array<{ data: string; pauseAfterMs?: number }>) {
    this.sequenceCalls.push({ sessionId, steps });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  syncWithState(state: any) {
    this.syncedStates.push(structuredClone(state));
    /* eslint-disable @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test mock state is untyped */
    const validIds = new Set(
      state.projects.flatMap((project: any) =>
        project.panels.map((panel: any) => createSessionId(project.id, panel.id)),
      ),
    );
    /* eslint-enable @typescript-eslint/no-explicit-any */
    for (const sessionId of [...this.sessions.keys()]) {
      if (!validIds.has(sessionId)) {
        this.sessions.delete(sessionId);
      }
    }
  }

  stopAll() {
    this.stopped = true;
    this.sessions.clear();
  }
}

export class FakeDockerManager extends EventEmitter {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare snapshot: any;
  declare refreshCount: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare actions: any[];

  constructor() {
    super();
    this.snapshot = {
      available: true,
      backend: "host",
      contexts: [],
      containers: [{ ID: "abc123", Names: "api" }],
      lazydocker: { available: true, backend: "host", error: "" },
      error: "",
      lastUpdatedAt: null,
    };
    this.refreshCount = 0;
    this.actions = [];
  }

  getSnapshot() {
    return this.snapshot;
  }

  async refresh() {
    this.refreshCount += 1;
    this.snapshot = { ...this.snapshot, lastUpdatedAt: new Date().toISOString() };
    this.emit("updated", this.snapshot);
    return this.snapshot;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async performAction(action: any, containerId: any) {
    this.actions.push({ action, containerId });
    return this.refresh();
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  findContainer(containerId: any) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return this.snapshot.containers.find((item: any) => item.ID === containerId) || null;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createShellLaunch(containerId: any) {
    return { file: "docker", args: ["exec", "-it", containerId, "sh"] };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createLogsLaunch(containerId: any) {
    return { file: "docker", args: ["logs", "-f", containerId] };
  }

  createLazydockerLaunch() {
    return { file: "lazydocker", args: [] };
  }

  invalidateBackendDetectionCache() {
    // no-op in tests
  }
}

export class FakeGitManager extends EventEmitter {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare snapshots: Map<any, any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare refreshArgs: any[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare actions: any[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare invalidateCalls: any[];
  declare refreshOptions: Array<{ reason?: string; priority?: string }>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare auditEntries: any[];
  declare interestedWorkspaces: WorkspaceState[];
  declare stageFile?: (
    workspace: WorkspaceState,
    options: { path: string; rootPath?: string },
  ) => Promise<{ ok: boolean; summary: string }>;

  constructor() {
    super();
    this.snapshots = new Map();
    this.refreshArgs = [];
    this.actions = [];
    this.invalidateCalls = [];
    this.refreshOptions = [];
    this.auditEntries = [];
    this.interestedWorkspaces = [];
  }

  _logGitAudit(entry: Record<string, unknown>) {
    this.auditEntries.push(entry);
  }

  invalidateSnapshotCache(workspaceId: string | null = null, rootPath: string | null = null, scope = "all") {
    this.invalidateCalls.push({ workspaceId, rootPath, scope });
  }

  registerWorkspaces() {
    return Promise.resolve();
  }
  setInterestedWorkspaces(workspaces: WorkspaceState[]) {
    this.interestedWorkspaces = workspaces;
    return Promise.resolve();
  }

  getProjectMap() {
    return Object.fromEntries(this.snapshots.entries());
  }

  getSnapshot(projectId: string) {
    return this.snapshots.get(projectId) || null;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async refreshWorkspaces(projects: any[] = [], options: { reason?: string; priority?: string } = {}) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this.refreshArgs.push(projects.map((project: any) => project.id));
    this.refreshOptions.push(options);
    this.snapshots = new Map(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      projects.map((project: any) => [
        project.id,
        {
          projectId: project.id,
          cwd: project.cwd || "",
          available: Boolean(project.cwd),
          root: project.cwd || "",
          repository: project.name || project.id,
          branch: "main",
          commitCount: 1,
          dirty: false,
          dirtyCount: 0,
          status: [],
          staged: [],
          unstaged: [],
          untracked: [],
          changes: {
            staged: {
              name: "Staged",
              files: [],
              diffStat: { files: 0, insertions: 0, deletions: 0, renames: 0, deletes: 0 },
            },
            unstaged: {
              name: "Unstaged",
              files: [],
              diffStat: { files: 0, insertions: 0, deletions: 0, renames: 0, deletes: 0 },
            },
            untracked: {
              name: "Untracked",
              files: [],
              diffStat: { files: 0, insertions: 0, deletions: 0, renames: 0, deletes: 0 },
            },
          },
          diffStat: { files: 0, insertions: 0, deletions: 0, renames: 0, deletes: 0 },
          log: [],
          isWorktree: false,
          isMainWorktree: true,
          worktreePath: project.cwd || "",
          mainWorktreePath: project.cwd || "",
          siblingWorktrees: [],
          upstream: "origin/main",
          baseBranch: "main",
          aheadCount: 0,
          behindCount: 0,
          compareWithBase: {
            baseBranch: "main",
            aheadCount: 0,
            behindCount: 0,
            commits: [],
            files: [],
            diffStat: { files: 0, insertions: 0, deletions: 0, renames: 0, deletes: 0 },
          },
          lastFetchAt: null,
          operationState: {
            kind: "idle",
            inProgress: false,
            label: "",
            details: "",
            conflicts: [],
            canContinue: false,
            canAbort: false,
          },
          lazygit: {
            available: project.kind !== "docker",
            backend: project.kind !== "docker" ? "host" : null,
            error: "",
            launch: project.kind !== "docker" ? { file: "lazygit", args: [] } : null,
          },
          error: "",
          lastUpdatedAt: new Date().toISOString(),
        },
      ]),
    );
    this.emit("updated", this.getProjectMap());
    return this.getProjectMap();
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async fetch(workspace: any, options?: any) {
    this.actions.push({ kind: "fetch", workspaceId: workspace.id, connection: options?.connection ?? null });
    return {
      ok: true,
      summary: "Fetch completed.",
      warnings: [],
      conflicts: [],
      rawOutput: "fetch ok",
      operationState: {
        kind: "idle",
        inProgress: false,
        label: "",
        details: "",
        conflicts: [],
        canContinue: false,
        canAbort: false,
      },
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async mergeIntoCurrent(workspace: any, payload: any) {
    this.actions.push({ kind: "merge", workspaceId: workspace.id, payload });
    return {
      ok: true,
      summary: "Merge completed.",
      warnings: [],
      conflicts: [],
      rawOutput: "merge ok",
      operationState: {
        kind: "idle",
        inProgress: false,
        label: "",
        details: "",
        conflicts: [],
        canContinue: false,
        canAbort: false,
      },
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async rebaseOnto(workspace: any, payload: any) {
    this.actions.push({ kind: "rebase", workspaceId: workspace.id, payload });
    return {
      ok: true,
      summary: "Rebase completed.",
      warnings: [],
      conflicts: [],
      rawOutput: "rebase ok",
      operationState: {
        kind: "idle",
        inProgress: false,
        label: "",
        details: "",
        conflicts: [],
        canContinue: false,
        canAbort: false,
      },
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async continueOperation(workspace: any) {
    this.actions.push({ kind: "continue", workspaceId: workspace.id });
    return {
      ok: true,
      summary: "Continue completed.",
      warnings: [],
      conflicts: [],
      rawOutput: "continue ok",
      operationState: {
        kind: "idle",
        inProgress: false,
        label: "",
        details: "",
        conflicts: [],
        canContinue: false,
        canAbort: false,
      },
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async abortOperation(workspace: any) {
    this.actions.push({ kind: "abort", workspaceId: workspace.id });
    return {
      ok: true,
      summary: "Abort completed.",
      warnings: [],
      conflicts: [],
      rawOutput: "abort ok",
      operationState: {
        kind: "idle",
        inProgress: false,
        label: "",
        details: "",
        conflicts: [],
        canContinue: false,
        canAbort: false,
      },
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async diffPreview(workspace: any, payload: any) {
    this.actions.push({ kind: "diff", workspaceId: workspace.id, payload });
    return {
      ok: true,
      scope: payload.scope || "unstaged",
      path: payload.path,
      diff: "diff --git a/file b/file",
      summary: "",
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createLazygitLaunch(projectId: any) {
    const launch = this.snapshots.get(projectId)?.lazygit?.launch;
    return launch ? { file: launch.file, args: [...launch.args] } : null;
  }
}

export class FakeTunnelManager extends EventEmitter {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare snapshot: any;
  declare refreshCount: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare startCalls: any[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  declare stopCalls: any[];

  constructor() {
    super();
    this.snapshot = {
      available: true,
      status: "idle",
      mode: "quick",
      publicUrl: "",
      localUrl: "",
      error: "",
      startedAt: null,
    };
    this.refreshCount = 0;
    this.startCalls = [];
    this.stopCalls = [];
  }

  getSnapshot() {
    return structuredClone(this.snapshot);
  }

  async refreshAvailability() {
    this.refreshCount += 1;
    this.snapshot = { ...this.snapshot, available: true };
    this.emit("updated", this.getSnapshot());
    return this.getSnapshot();
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async startQuickTunnel(localUrl: any) {
    this.startCalls.push(localUrl);
    this.snapshot = {
      ...this.snapshot,
      available: true,
      status: "connected",
      localUrl,
      publicUrl: "https://termhub.example.com",
      error: "",
      startedAt: new Date().toISOString(),
    };
    this.emit("updated", this.getSnapshot());
    return this.getSnapshot();
  }

  async stop(options = {}) {
    this.stopCalls.push(options);
    this.snapshot = {
      ...this.snapshot,
      status: "idle",
      publicUrl: "",
      localUrl: "",
      error: "",
    };
    this.emit("updated", this.getSnapshot());
    return this.getSnapshot();
  }

  applyExternalError(message: string) {
    this.snapshot = { ...this.snapshot, status: "idle", error: message || "" };
    this.emit("updated", this.getSnapshot());
  }

  applyExternalConnecting() {
    this.snapshot = { ...this.snapshot, status: "connecting", error: "" };
    this.emit("updated", this.getSnapshot());
  }
}

export function createPluginManagerStub() {
  return Promise.resolve({
    getPlugins() {
      return [
        {
          id: "system-monitor",
          name: "System Monitor",
          kind: "terminal",
          icon: "SM",
          error: null,
          workspaceDefaults: {
            name: "System Monitor",
            icon: "SM",
            kind: "terminal",
            panels: [{ id: "monitor", title: "Monitor", command: "" }],
          },
        },
      ];
    },
    getWorkspaceTemplate() {
      return null;
    },
    async stopAll() {},
  });
}

export async function createFixture({
  initialState,
  execFileTextImpl,
  dependencies = {},
  // A caller may pin the data dir instead of getting a fresh one. Two runtimes over the SAME path
  // are the "second process, one installation" case; two runtimes over different paths are two
  // independent desktops (review 2 §Multiwindow).
  dataDir,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: test fixture accepts open-ended initial state and dependencies
}: { initialState?: any; execFileTextImpl?: any; dependencies?: any; dataDir?: string } = {}) {
  // Hosted Windows runners create SQLite databases much faster on their scratch
  // disk. Leave OS temp paths for Git and WSL alone. Internal MCP worktree
  // tests timed out intermittently with app data on the other drive.
  const scratch =
    process.platform === "win32" &&
    process.env.GITHUB_ACTIONS === "true" &&
    !dependencies?.enableInternalMcp &&
    process.env.RUNNER_TEMP;
  const userDataPath = dataDir || (await fs.mkdtemp(path.join(scratch || os.tmpdir(), "strideterm-runtime-")));
  const store = createMemoryStore(initialState);
  const sessionManager = new FakeSessionManager();
  const docker = new FakeDockerManager();
  const git = new FakeGitManager();
  const tunnel = new FakeTunnelManager();
  const reviewBridgeStore = {
    getPullRequestContext: vi.fn(() => null),
    saveDraftResponse: vi.fn().mockResolvedValue(null),
    queueDraftResponse: vi.fn().mockResolvedValue(null),
    syncPendingDrafts: vi.fn().mockResolvedValue(null),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const execFileText = execFileTextImpl || vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
  const checkRemoteOrigin = vi.fn().mockResolvedValue(undefined);

  const runtime = await createRuntime({
    userDataPath,
    builtinPluginsDir: null as unknown as string,
    dependencies: {
      createStore: async () => store,

      SessionManager: class extends FakeSessionManager {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        constructor(opts: any) {
          super();
          sessionManager.getSessionEnv = typeof opts?.getSessionEnv === "function" ? opts.getSessionEnv : null;
          sessionManager.getSessionLaunch = typeof opts?.getSessionLaunch === "function" ? opts.getSessionLaunch : null;
          sessionManager.isBracketedPasteEnabled =
            typeof opts?.isBracketedPasteEnabled === "function" ? opts.isBracketedPasteEnabled : null;
          return sessionManager;
        }
      },
      DockerManager: class extends FakeDockerManager {
        constructor() {
          super();
          return docker;
        }
      },
      GitManager: class extends FakeGitManager {
        constructor() {
          super();
          return git;
        }
      },
      CloudflareTunnelManager: class extends FakeTunnelManager {
        constructor() {
          super();
          return tunnel;
        }
      },
      createPluginManager: createPluginManagerStub,
      createReviewBridgeStore: async () => reviewBridgeStore,
      execFileText,
      checkRemoteOrigin,
      // Limit warnings are on by default: no test may reach the real CLIs through them.
      readAccountUsage: async () => [],
      ...dependencies,
    },
  });

  return {
    runtime,
    store,
    sessionManager,
    docker,
    git,
    tunnel,
    reviewBridgeStore,
    execFileText,
    checkRemoteOrigin,
    userDataPath,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const fixtures: any[] = [];
export const tempPaths: string[] = [];

export async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => {
      const address = socket.address();
      if (!address || typeof address === "string") return reject(new Error("Expected TCP address"));
      socket.close(() => resolve(address.port));
    });
  });
}

// Windows holds file handles for a few ms after a watcher / log writer
// closes, so a synchronous `fs.rm({ recursive: true, force: true })` right
// after `runtime.stop()` often hits ENOTEMPTY / EBUSY. Node's `maxRetries`
// + `retryDelay` is the canonical workaround.
export const RM_OPTS = {
  recursive: true,
  force: true,
  maxRetries: process.platform === "win32" ? 10 : 5,
  retryDelay: 100,
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- runtime test fixture is shared across manager variants
export function watchOperation(fixture: { runtime: any }): (operationId: string) => Promise<OperationFinished> {
  const outcomes = new Map<string, OperationFinished>();
  const waiters = new Map<string, (event: OperationFinished) => void>();
  fixture.runtime.on(OPERATION_FINISHED_CHANNEL, (event: OperationFinished) => {
    outcomes.set(event.operationId, event);
    waiters.get(event.operationId)?.(event);
  });
  return (operationId) => {
    const outcome = outcomes.get(operationId);
    if (outcome) return Promise.resolve(outcome);
    return new Promise((resolve) => waiters.set(operationId, resolve));
  };
}

/**
 * An OS keychain that works. Mobile's keys are never stored as plaintext, so a runtime whose store has
 * no secure storage cannot run Mobile at all (the tests for that build the fixture without this).
 */
export const ENCRYPTING_SAFE_STORAGE = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(`encrypted:${value}`, "utf8"),
  decryptString: (value: Buffer) => value.toString("utf8").replace(/^encrypted:/, ""),
};

export function configureInMemoryMobileRuntime(): void {
  vi.stubEnv("STRIDETERM_ENV", "local");
  vi.stubEnv("STRIDETERM_MOBILE_FIREBASE_PROJECT_ID", "demo-strideterm-runtime");
  vi.stubEnv("FIREBASE_AUTH_EMULATOR_HOST", "127.0.0.1:9099");
  vi.stubEnv("FIREBASE_DATABASE_EMULATOR_HOST", "127.0.0.1:9000");
  vi.stubEnv("FIREBASE_FUNCTIONS_EMULATOR_HOST", "127.0.0.1:5001");
}

/** Call once at the top level of every runtime test file. */
export function registerRuntimeCleanup(): void {
  afterEach(async () => {
    await Promise.all(
      fixtures.splice(0).map(async (fixture) => {
        await fixture.runtime.stop();
        await fs.rm(fixture.userDataPath, RM_OPTS);
      }),
    );
    await Promise.all(tempPaths.splice(0).map((targetPath) => fs.rm(targetPath, RM_OPTS)));
    vi.unstubAllEnvs();
  });
}

// Two-workspace fixture used by the hook-alert tests: the "frontend" panel is
// the visible one, so "backend:shell" is off-screen and therefore alertable.
//
// `agent: true` makes the off-screen panel run `claude`, which is what marks
// its signal agent-like — a precondition of auto-approval (an approval is only
// ever answered for a session THIS instance is driving). The alert tests leave
// it off so they exercise the plain path.
export function questionFixtureState({ agent = false }: { agent?: boolean } = {}) {
  const backendPanel = agent
    ? { id: "shell", title: "Claude Code", command: "claude", shell: true, startup: "default" }
    : { id: "shell", title: "Shell", command: "", shell: true, startup: "default" };
  return {
    activeProjectId: "frontend",
    projects: [
      {
        id: "frontend",
        name: "Frontend",
        kind: "terminal",
        cwd: "/tmp/frontend",
        activePanelId: "claude",
        panels: [{ id: "claude", title: "Claude Code", command: "claude", shell: true, startup: "default" }],
      },
      {
        id: "backend",
        name: "Backend",
        kind: "terminal",
        cwd: "/tmp/backend",
        activePanelId: "shell",
        panels: [backendPanel],
      },
    ],
  };
}

// The parked PermissionRequest summary for the fixture's off-screen panel.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function pendingPermissionOf(fixture: any) {
  const queue = fixture.runtime._sessionSignalsForTest().get("backend:shell")?.pendingPermissions ?? [];
  return queue.length ? queue[queue.length - 1] : null;
}

// Bring "backend:shell" into the state every hook alert needs: not visible,
// past the initial warm-up cooldown, and with user input recorded.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function armQuestionSession(fixture: any) {
  await fixture.runtime.syncAttentionContext({ visibleSessionIds: ["frontend:claude"] });
  fixture.sessionManager.emit("terminal:data", { sessionId: "backend:shell", data: "$ " });
  await vi.advanceTimersByTimeAsync(16_000);
  fixture.runtime.writeToSession("backend:shell", "claude\r");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function makeTaskWorkspace(overrides: Partial<any> = {}): any {
  const id = overrides.id || `ws-${Math.random().toString(36).slice(2, 8)}`;
  const workerPanelId = "panel-worker";
  const judgePanelId = "panel-judge";
  return {
    id,
    name: overrides.name || "Recovery test task",
    kind: "task",
    cwd: overrides.cwd || "/tmp/test-task",
    profileId: overrides.profileId || "default",
    activePanelId: "panel-dashboard",
    panels: [
      { id: "panel-dashboard", title: "Dashboard", command: "__task-dashboard__", startup: "none" },
      { id: workerPanelId, title: "Worker", command: "echo worker", startup: "default" },
      { id: judgePanelId, title: "Judge", command: "echo judge", startup: "default" },
    ],
    task: {
      taskId: overrides.taskId || `task-${id}`,
      description: "test task",
      parentWorkspaceId: "",
      worktreeBase: "",
      worktreeBranch: "",
      workerPanelId,
      judgePanelId,
      maxRounds: overrides.maxRounds ?? 5,
      showerInterval: 5,
      state: overrides.state ?? "running",
      currentRound: overrides.currentRound ?? 2,
      rounds: [],
      lastShowerRound: 0,
      lastJudgeInstructions: "",
      promptSent: true,
      pausedFromState: "",
      showerResumePrompt: "",
      ...overrides.task,
    },
  };
}

export function makeProfileSwitchState() {
  return {
    activeProjectId: "ws-a1",
    profiles: [
      { id: "profile-a", name: "Profile A", color: "#aaa" },
      { id: "profile-b", name: "Profile B", color: "#bbb" },
    ],
    projects: [
      {
        id: "ws-a1",
        name: "A1",
        kind: "terminal",
        profileId: "profile-a",
        cwd: "/tmp/a1",
        activePanelId: "shell",
        panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
      },
      {
        id: "ws-b1",
        name: "B1",
        kind: "terminal",
        profileId: "profile-b",
        cwd: "/tmp/b1",
        activePanelId: "shell",
        panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
      },
    ],
    windowSlots: [
      {
        id: "win-1",
        profileId: "profile-a",
        activeWorkspaceId: "ws-a1",
        activeSessionId: "ws-a1:shell",
        bounds: { x: 0, y: 0, width: 1280, height: 800 },
        lastFocusedAt: 1000,
      },
    ],
  };
}
