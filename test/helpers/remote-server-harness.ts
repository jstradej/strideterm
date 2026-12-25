/**
 * Shared set-up for the `remote-server*.test.ts` files: the runtime stubs, server helpers and WebSocket client helpers.
 */
import { TerminalReplayStore } from "../../electron/backend/terminal-replay-buffer.js";
import { vi } from "vitest";
import net from "node:net";
import path from "node:path";
import fs from "node:fs/promises";
import { WebSocket } from "ws";
import { getLogDir } from "../../electron/backend/logger.js";
import { startRemoteServer } from "../../electron/backend/remote-server.js";

export async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

// The audit logger writes through winston's async file stream and closing it does not wait for the
// flush, so callers read it inside `vi.waitFor` instead of once.
export async function readAuditLog(name: string): Promise<string> {
  try {
    return await fs.readFile(path.join(getLogDir(), `${name}.log`), "utf8");
  } catch {
    return "";
  }
}
// Runtime mock that captures event handlers so a test can drive terminal:data
// / terminal:exit emissions, and serves per-session replay snapshots.
// `initialStateDelayMs` simulates the real runtime's slow getInitialState
// (git/docker refreshes) — needed to prove a subscribe arriving during that
// window is not dropped.
export function makeStreamingRuntime(auth: string, port: number, opts: { initialStateDelayMs?: number } = {}) {
  const payload = {
    appState: {
      settings: { remoteAccess: { enabled: true, host: "127.0.0.1", port, token: auth } },
      profiles: [
        { id: "p1", name: "P1", color: "#fff", workspaceIds: [] },
        { id: "p2", name: "P2", color: "#fff", workspaceIds: [] },
      ],
      workspaces: [
        { id: "ws1", name: "WS1", profileId: "p1", panels: [{ id: "a" }, { id: "b" }] },
        { id: "ws2", name: "WS2", profileId: "p2", panels: [{ id: "a" }, { id: "b" }] },
      ],
      // p1 is the first open desktop profile → fallback binding for token clients.
      windowSlots: [
        { id: "win-1", profileId: "p1", activeWorkspaceId: "ws1" },
        { id: "win-2", profileId: "p2", activeWorkspaceId: "ws2" },
      ],
    },
    // Heavy domains so the slim-core contract has something to strip. A single
    // shared object mutated in place by _bumpGit so revision changes are
    // observable to the interest/invalidate path.
    git: {
      connections: [],
      workspaces: {
        ws1: {
          available: true,
          branch: "main",
          dirty: false,
          dirtyCount: 0,
          lastChangeAt: "2026-07-15T10:00:00Z",
          dataRevision: "git-rev-1",
          lastUpdatedAt: "2026-07-15T10:00:00Z",
          log: [{ subject: "HEAVY-GIT-LOG-ENTRY".repeat(20) }],
          roots: { "/repo": {} },
        },
        ws2: { available: true, branch: "dev", dirty: false, dirtyCount: 0, lastUpdatedAt: "z", log: [] },
      },
      activeWorkspace: null,
    },
    azureDevops: {
      connections: [{ id: "az1", profileId: "p1" }],
      inbox: { needsMyReview: [{ prKey: "azure:pr1", connectionId: "az1" }], needsAttention: [] },
      pullRequests: { "azure:pr1": { prKey: "azure:pr1", profileId: "p1", threads: ["HEAVY-THREAD".repeat(20)] } },
      reviewActivity: [],
      sync: {},
    },
    github: {
      connections: [],
      inbox: {},
      pullRequests: { "gh:pr1": { prKey: "gh:pr1", profileId: "p1" } },
      reviewActivity: [],
      sync: {},
    },
    gitlab: {
      connections: [
        { id: "gl1", profileId: "p1", hostUrl: "https://gitlab.example", token: { scopes: ["api"] } },
        { id: "gl2", profileId: "p2", hostUrl: "https://gitlab.example" },
      ],
      inbox: {
        needsMyReview: [
          { prKey: "gl1:7:1", connectionId: "gl1" },
          { prKey: "gl2:8:2", connectionId: "gl2" },
        ],
        needsAttention: [],
      },
      pullRequests: {
        "gl1:7:1": { prKey: "gl1:7:1", connectionId: "gl1", profileId: "p1", threads: ["HEAVY-THREAD".repeat(20)] },
        "gl2:8:2": { prKey: "gl2:8:2", connectionId: "gl2", profileId: "p2" },
      },
      reviewActivity: [],
      sync: {},
    },
    reviewBridge: {
      agentPrompts: [{ promptId: "ap1", title: "Prompt", updatedAt: "2026-07-15T10:00:00Z" }],
      pullRequests: {},
    },
    docker: {
      available: true,
      lastUpdatedAt: "2026-07-15T12:00:00Z",
      containers: [{ ID: "c1", State: "running" }],
      images: [{ ID: "HEAVY-IMAGE" }],
      volumes: [],
      networks: [],
      backends: [],
      contexts: [],
      lazydocker: {},
    },
  };
  const handlers: Record<string, ((p: unknown) => void)[]> = {};
  const replay = new Map<string, { data: string; throughSeq: number }>();
  const replayStore = new TerminalReplayStore(1024);
  // Fired the instant the server snapshots a session's replay inside the
  // subscribe critical section — lets a test inject a live frame at exactly
  // that point to guard the no-`await`-before-set-add ordering invariant.
  let onSnapshot: ((sessionId: string) => void) | null = null;
  // Records the viewer id each per-PR review mutation received, so a test can
  // prove they are now routed through the profile-bound viewer path (#62).
  const azureMutationCalls: { method: string; prKey?: string; windowId?: string }[] = [];
  // Same, for git conflict-resolution ops now routed through slotAwareRoute.
  const gitConflictCalls: { method: string; workspaceId?: string; windowId?: string }[] = [];
  // Same, for the PR mutations moved into slotAwareRoute this round: azure/github
  // mark-seen, github comment/review and review-bridge sync (#32/#58/#63).
  const prMutationCalls: { method: string; prKey?: string; windowId?: string }[] = [];
  const reviewStartCalls: { provider: string; prKey: string; windowId?: string }[] = [];
  // Records every docker shell runtime call (open/write/resize/close) so a test
  // can assert the HTTP route / WS message handler forwarded the right args.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dockerShellCalls: Record<string, any>[] = [];
  const gitInterestCalls: {
    ownerId: string;
    workspaceId: string;
    rootPath: string;
    scope: string;
    active: boolean;
    windowId?: string;
  }[] = [];
  const gitInterestOwners = new Map<string, (typeof gitInterestCalls)[number]>();
  const dockerShellCallbacks = new Map<
    string,
    { onData: (sid: string, data: string) => void; onClose: (sid: string, code: number | null) => void }
  >();
  const runtime = {
    getPayload: () => payload,
    isSshTestSessionId: (sessionId: unknown) => typeof sessionId === "string" && sessionId.startsWith("ssh-test:"),
    _azureMutationCalls: azureMutationCalls,
    _gitConflictCalls: gitConflictCalls,
    _prMutationCalls: prMutationCalls,
    _reviewStartCalls: reviewStartCalls,
    prepareReviewPrAction: vi.fn(async (input: { action?: string }, _viewerId?: string) =>
      input.action
        ? { proposed: true as const }
        : {
            snapshot: {
              prKey: "gh:pr1",
              teamReviewers: true,
              supportedActions: ["approve", "request_review", "rerequest_review"],
              mergeMethods: { allowed: ["squash"], viewerDefault: "squash" },
            },
          },
    ),
    startPullRequestReview: async (input: { provider: string; prKey: string }, windowId?: string) => {
      reviewStartCalls.push({ provider: input.provider, prKey: input.prKey, windowId });
      return { started: true, operationId: "review-op-http", replayed: false };
    },
    // Mark-seen / github comment+review / review-bridge sync are now viewer-bound:
    // each records the windowId it received so a test can assert it is a
    // `remote:` viewer id (was a viewerless global path).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    markAzurePullRequestSeen: async (prKey: any, windowId?: string) => {
      prMutationCalls.push({ method: "azure-seen", prKey, windowId });
      return payload;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    markGitHubPullRequestSeen: async (prKey: any, windowId?: string) => {
      prMutationCalls.push({ method: "github-seen", prKey, windowId });
      return payload;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    commentGitHubPullRequest: async (p: any, windowId?: string) => {
      prMutationCalls.push({ method: "github-comment", prKey: p?.prKey, windowId });
      return payload;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    submitGitHubPullRequestReview: async (p: any, windowId?: string) => {
      prMutationCalls.push({ method: "github-review", prKey: p?.prKey, windowId });
      return payload;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    syncReviewBridgePullRequest: async (p: any, windowId?: string) => {
      prMutationCalls.push({ method: "review-sync", prKey: p?.prKey, windowId });
      return payload;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rerunAzureCheck: async (prKey: any, _checkItem: any, windowId?: string) => {
      prMutationCalls.push({ method: "azure-rerun", prKey, windowId });
      return payload;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rerunGitHubCheck: async (prKey: any, _checkItem: any, windowId?: string) => {
      prMutationCalls.push({ method: "github-rerun", prKey, windowId });
      return payload;
    },
    // GitLab: every mutation records the viewer id it received (same contract as GitHub's).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    markGitLabPullRequestSeen: async (prKey: any, windowId?: string) => {
      prMutationCalls.push({ method: "gitlab-seen", prKey, windowId });
      return payload;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    commentGitLabPullRequest: async (p: any, windowId?: string) => {
      prMutationCalls.push({ method: "gitlab-comment", prKey: p?.prKey, windowId });
      return payload;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    updateGitLabThreadStatus: async (p: any, windowId?: string) => {
      prMutationCalls.push({ method: "gitlab-thread", prKey: p?.prKey, windowId });
      return payload;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    setGitLabReviewDecision: async (p: any, windowId?: string) => {
      prMutationCalls.push({ method: "gitlab-decision", prKey: p?.prKey, windowId });
      return payload;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rerunGitLabCheck: async (prKey: any, _checkItem: any, windowId?: string) => {
      prMutationCalls.push({ method: "gitlab-rerun", prKey, windowId });
      return payload;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    cancelGitLabCheck: async (prKey: any, _checkItem: any, windowId?: string) => {
      prMutationCalls.push({ method: "gitlab-cancel", prKey, windowId });
      return payload;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    saveGitLabConnection: async (connection: any, windowId?: string) => {
      prMutationCalls.push({ method: "gitlab-save-connection", prKey: connection?.hostUrl, windowId });
      return payload;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    deleteGitLabConnection: async (connectionId: any, windowId?: string) => {
      prMutationCalls.push({ method: "gitlab-delete-connection", prKey: connectionId, windowId });
      return payload;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    gitlabListRemoteBranches: async (p: any, windowId?: string) => {
      prMutationCalls.push({ method: "gitlab-list-remote-branches", prKey: p?.workspaceId, windowId });
      return { branches: [] };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    gitlabCreatePullRequest: async (p: any, windowId?: string) => {
      prMutationCalls.push({ method: "gitlab-create-pull-request", prKey: p?.workspaceId, windowId });
      return { result: {} };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    gitlabQuickFixListRepos: async (p: any, windowId?: string) => {
      prMutationCalls.push({ method: "gitlab-quickfix-repos", prKey: p?.connectionId, windowId });
      return { repositories: [] };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    gitlabQuickFixListBranches: async (p: any, windowId?: string) => {
      prMutationCalls.push({ method: "gitlab-quickfix-branches", prKey: p?.projectId, windowId });
      return { branches: [] };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    queryGitLabAuditLog: (p: any, windowId?: string) => {
      prMutationCalls.push({ method: "gitlab-audit-query", prKey: p?.connectionId, windowId });
      return { entries: [], total: 0 };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getGitLabAuditStats: (p: any, windowId?: string) => {
      prMutationCalls.push({ method: "gitlab-audit-stats", prKey: p?.connectionId, windowId });
      return { total: 0 };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    readGitLabJobLog: async (p: any, windowId?: string) => {
      prMutationCalls.push({ method: "gitlab-job-log", prKey: p?.prKey, windowId });
      return { prKey: p?.prKey, jobId: p?.jobId, projectId: 7, text: "build ok\n", truncated: false, totalBytes: 9 };
    },
    setGitHubReviewThreadResolved: async (p: { prKey: string }, windowId?: string) => {
      prMutationCalls.push({ method: "github-thread-resolution", prKey: p.prKey, windowId });
      return payload;
    },
    // Agent-prompt reset returns the full payload (a v2 client gets an ack that
    // NAMES the agent-prompts resource so the mounted review pane refetches it).
    resetAgentPrompts: async () => payload,
    // Docker refresh — a full-payload result a v2 client must receive as an ack.
    refreshDockerState: async () => payload,
    // Review Git: answers at once with an operation id; the outcome arrives by event / payload.
    startReviewGitOperation: async (input: { workspaceId: string; kind: string }, windowId?: string) => ({
      started: true,
      operationId: `op-${input.kind}-${input.workspaceId}-${windowId || "none"}`,
    }),
    // Docker interactive shell — mirrors the real runtime's dockerShellOpen/
    // Write/Resize/Close (electron/backend/runtime.ts): open records the
    // onData/onClose callbacks the caller wired up (broadcast over the WS in
    // production) so a test can trigger them via _emitDockerShellData/Close.
    async dockerShellOpen(
      sessionId: string,
      containerId: string,
      backendId: string,
      contextName: string,
      cols: number,
      rows: number,
      onData: (sid: string, data: string) => void,
      onClose: (sid: string, code: number | null) => void,
    ) {
      dockerShellCalls.push({ method: "open", sessionId, containerId, backendId, contextName, cols, rows });
      dockerShellCallbacks.set(sessionId, { onData, onClose });
    },
    dockerShellWrite(sessionId: string, data: string) {
      dockerShellCalls.push({ method: "write", sessionId, data });
    },
    dockerShellResize(sessionId: string, cols: number, rows: number) {
      dockerShellCalls.push({ method: "resize", sessionId, cols, rows });
    },
    dockerShellClose(sessionId: string) {
      dockerShellCalls.push({ method: "close", sessionId });
      dockerShellCallbacks.delete(sessionId);
    },
    // Conflict-resolution ops record the viewer id (windowId) they received so a
    // test can prove they are now profile-bound (was a viewerless global path).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    gitSkipCommit: async (p: any, windowId?: string) => {
      gitConflictCalls.push({ method: "skip", workspaceId: p?.workspaceId, windowId });
      return { ok: true, payload };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    gitResolveConflict: async (p: any, windowId?: string) => {
      gitConflictCalls.push({ method: "resolve", workspaceId: p?.workspaceId, windowId });
      return { ok: true, payload };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    gitListConflicts: async (p: any, windowId?: string) => {
      gitConflictCalls.push({ method: "list", workspaceId: p?.workspaceId, windowId });
      return { ok: true, conflicts: [] };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    commentAzurePullRequest: async (p: any, windowId?: string) => {
      azureMutationCalls.push({ method: "comment", prKey: p?.prKey, windowId });
      return payload;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    updateAzureThreadStatus: async (p: any, windowId?: string) => {
      azureMutationCalls.push({ method: "thread", prKey: p?.prKey, windowId });
      return payload;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    voteAzurePullRequest: async (p: any, windowId?: string) => {
      azureMutationCalls.push({ method: "vote", prKey: p?.prKey, windowId });
      return payload;
    },
    // A NAVIGATION mutation the renderer adopts synchronously — returns the
    // full payload, which a v2 client must receive as the slim CORE (not an ack).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    saveWorkspace: async (_ws: any, _windowId?: string) => payload,
    getInitialState: async () => {
      if (opts.initialStateDelayMs) {
        await new Promise((r) => setTimeout(r, opts.initialStateDelayMs));
      }
      return payload;
    },
    setRemoteInfo: () => undefined,
    listRemoteUrls: () => [],
    on: (channel: string, handler: (p: unknown) => void) => {
      (handlers[channel] ||= []).push(handler);
      return () => undefined;
    },
    writeToSession: () => undefined,
    submitToSession: () => undefined,
    resizeSession: () => undefined,
    setRemoteClientRegistry: () => undefined,
    jiraRemoteEnsureWorkspace: async (_profileId: string): Promise<unknown> => null,
    // A mutation-shaped result: a runtime method that wraps the full payload
    // under `.payload` (git ops return `{ ok, payload }`). The adapter must
    // slim the NESTED payload, not just top-level ones.
    getWorkspaceProfileId: (id: string) => payload.appState.workspaces.find((ws) => ws.id === id)?.profileId ?? null,
    refreshGitState: vi.fn(async (_id: string, options: { ackOnly?: boolean }) =>
      options.ackOnly ? undefined : { ok: true, payload },
    ),
    setGitInterest: (
      ownerId: string,
      workspaceId: string,
      rootPath: string,
      scope: string,
      active: boolean,
      windowId?: string,
    ) => {
      if (workspaceId === "ws1" && rootPath && !["/repo", "/repo/other"].includes(rootPath))
        throw new Error("Git root is not part of this workspace.");
      const call = { ownerId, workspaceId, rootPath, scope, active, windowId };
      gitInterestCalls.push(call);
      if (active) gitInterestOwners.set(ownerId, call);
      else gitInterestOwners.delete(ownerId);
    },
    clearGitInterestOwners: (prefix: string) => {
      for (const [ownerId, owner] of gitInterestOwners) {
        if (!ownerId.includes(prefix)) continue;
        gitInterestOwners.delete(ownerId);
        gitInterestCalls.push({ ...owner, active: false });
      }
    },
    getTerminalReplaySnapshot: (sessionId: string) => {
      const snap = replay.get(sessionId) || { data: "", throughSeq: 0 };
      onSnapshot?.(sessionId);
      return snap;
    },
    getTerminalReplayUpdate: (sessionId: string, have?: { epoch: string; seq: number }) => {
      const update = replayStore.update(sessionId, have);
      onSnapshot?.(sessionId);
      return update;
    },
    _replayStore: replayStore,
    _selectSlotSession: (sessionId: string) => {
      Object.assign(payload.appState.windowSlots[0]!, { activeSessionId: sessionId });
    },
    // test hooks
    _onSnapshot: (fn: (sessionId: string) => void) => {
      onSnapshot = fn;
    },
    _dockerShellCalls: dockerShellCalls,
    _gitInterestCalls: gitInterestCalls,
    _gitInterestOwners: gitInterestOwners,
    _emitDockerShellData: (sessionId: string, data: string) =>
      dockerShellCallbacks.get(sessionId)?.onData(sessionId, data),
    _emitDockerShellClose: (sessionId: string, code: number | null) =>
      dockerShellCallbacks.get(sessionId)?.onClose(sessionId, code),
    _emit: (channel: string, p: unknown) => (handlers[channel] || []).forEach((h) => h(p)),
    _setReplay: (sessionId: string, data: string, throughSeq: number) => replay.set(sessionId, { data, throughSeq }),
    _setWorkspaceProfile: (workspaceId: string, profileId: string) => {
      const ws = payload.appState.workspaces.find((w) => w.id === workspaceId);
      if (ws) ws.profileId = profileId;
    },
    _removePanel: (workspaceId: string, panelId: string) => {
      const ws = payload.appState.workspaces.find((w) => w.id === workspaceId);
      if (ws) ws.panels = ws.panels.filter((p) => p.id !== panelId);
    },
    _addPanel: (workspaceId: string, panelId: string) => {
      const ws = payload.appState.workspaces.find((w) => w.id === workspaceId);
      if (ws && !ws.panels.some((p) => p.id === panelId)) ws.panels.push({ id: panelId });
    },
    // Bump a git workspace's revision so the interest/invalidate path fires.
    _bumpGit: (workspaceId: string, revision: string) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const snap = (payload as any).git.workspaces[workspaceId];
      if (snap) {
        snap.dataRevision = revision;
      }
    },
    _touchGitTimestamp: (workspaceId: string, ts: string) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const snap = (payload as any).git.workspaces[workspaceId];
      if (snap) snap.lastUpdatedAt = ts;
    },
  };
  return runtime;
}

export type WsClient = {
  ws: WebSocket;
  messages: { type: string; payload?: unknown }[];
  opened: Promise<void>;
  closeCode: () => number | null;
};

export function connectWs(
  port: number,
  auth: string,
  clientId: string,
  profileId?: string,
  sp?: number,
  opts?: { caps?: string; rev?: number; params?: Record<string, string> },
): WsClient {
  const q = new URLSearchParams({ token: auth, clientId });
  if (profileId) q.set("profileId", profileId);
  if (sp) q.set("sp", String(sp));
  if (opts?.caps !== undefined) q.set("caps", opts.caps);
  if (opts?.rev !== undefined) q.set("rev", String(opts.rev));
  for (const [key, value] of Object.entries(opts?.params ?? {})) q.set(key, value);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${q.toString()}`);
  const messages: { type: string; payload?: unknown }[] = [];
  let code: number | null = null;
  ws.on("message", (raw: Buffer) => {
    try {
      messages.push(JSON.parse(raw.toString()));
    } catch {
      // ignore non-JSON
    }
  });
  ws.on("close", (c: number) => {
    code = c;
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.on("open", () => resolve());
    ws.on("error", reject);
  });
  return { ws, messages, opened, closeCode: () => code };
}

export const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitUntil(fn: () => boolean, timeout = 1500): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return true;
    await delay(10);
  }
  return fn();
}

export const terminalFrames = (c: WsClient) =>
  c.messages.filter((m) => m.type === "terminal:data" || m.type === "terminal:replay");
export type FramePayload = { sessionId?: string; data?: string; throughSeq?: number };
export const framePayload = (m: { payload?: unknown }): FramePayload => (m.payload || {}) as FramePayload;

export async function withServer(
  auth: string,
  run: (ctx: {
    port: number;
    runtime: ReturnType<typeof makeStreamingRuntime>;
    server: Awaited<ReturnType<typeof startRemoteServer>>;
  }) => Promise<void>,
  opts: {
    initialStateDelayMs?: number;
    congestionCloseGraceMs?: number;
    socketStallGraceMs?: number;
    socketStallSweepMs?: number;
    socketBufferedAmount?: (socket: WebSocket) => number;
  } = {},
): Promise<void> {
  const port = await getFreePort();
  const runtime = makeStreamingRuntime(auth, port, opts);
  const server = await startRemoteServer({
    runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
    staticRoot: process.cwd(),
    congestionCloseGraceMs: opts.congestionCloseGraceMs,
    socketStallGraceMs: opts.socketStallGraceMs,
    socketStallSweepMs: opts.socketStallSweepMs,
    socketBufferedAmount: opts.socketBufferedAmount as ((socket: import("ws").WebSocket) => number) | undefined,
  });
  try {
    await run({ port, runtime, server });
  } finally {
    await server.close();
  }
}
