/**
 * Lightweight mock server for E2E testing.
 *
 * Serves fixture JSON payloads on the same HTTP + WebSocket endpoints that
 * remote-server.js uses, and proxies all other requests to the Vite dev server.
 * This lets the strIDEterm frontend load from a single origin and connect in
 * "remote" mode without a real Electron backend.
 *
 * Usage:
 *   node test/mock-server.js [fixture-name] [--port 3999]
 *
 * The fixture name maps to test/fixtures/<name>.json (default: "empty-state").
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { fileURLToPath } from "node:url";
import { parseGitLabIssueReference } from "../electron/shared/gitlab-issues.js";
import type { AttentionAlert } from "../electron/shared/types/state.js";
import {
  AUTOMATION_RUN_FINISHED_CHANNEL,
  type AutomationRunFinished,
} from "../electron/shared/automation-events-channel.js";
import {
  buildRemoteCore,
  buildResourceDetail,
  resourceRevision,
  isKnownResourceKey,
  resourceProfileAuthorized,
  selectCapabilities,
  servesRemoteCore,
  looksLikeStatePayload,
  REMOTE_STATE_PROTOCOL,
} from "../electron/backend/remote-core.js";
import { rebaseTabTemplates } from "../electron/shared/tab-templates.js";
import {
  AGENT_HANDOFF_OPTIONS_ROUTE,
  START_AGENT_HANDOFF_ROUTE,
  type AgentHandoffOptions,
  type AgentHandoffOptionsInput,
  type StartAgentHandoffInput,
} from "../electron/shared/agent-handoff.js";
import {
  OPERATION_FINISHED_CHANNEL,
  type OperationFinished,
  type OperationsState,
} from "../electron/shared/operation-events.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// VITE_DEV_PORT lets test runners point the mock server at a vite instance on
// a non-default port — useful when the default 1420 is already taken by an
// unrelated dev session in another worktree.
const VITE_ORIGIN = process.env.VITE_DEV_ORIGIN || `http://127.0.0.1:${process.env.VITE_DEV_PORT || "1420"}`;
const WORKSPACE_GRID_SLOT_COUNTS: Record<string, number> = {
  cols: 2,
  rows: 2,
  "top-split": 3,
  "left-split": 3,
  grid: 4,
};

function normalizeWorkspaceGridIds(layout: string, workspaceIds?: (string | null)[]): (string | null)[] | null {
  const slots = WORKSPACE_GRID_SLOT_COUNTS[layout];
  if (!slots) return null;
  const ids: (string | null)[] = [];
  for (let i = 0; i < slots; i += 1) {
    ids.push(workspaceIds?.[i] ?? null);
  }
  return ids;
}

function compactWorkspaceGridIds(layout: string, workspaceIds?: (string | null)[]): (string | null)[] | null {
  const slots = WORKSPACE_GRID_SLOT_COUNTS[layout];
  if (!slots) return null;
  const existing = (workspaceIds || []).filter((id): id is string => typeof id === "string");
  const ids: (string | null)[] = [];
  for (let i = 0; i < slots; i += 1) {
    ids.push(existing[i] ?? null);
  }
  return ids;
}

function parseArgs(argv: string[]): { fixture: string; port: number } {
  let fixture = "empty-state";
  let port = 3999;
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--port" && argv[i + 1]) {
      port = Number(argv[i + 1]);
      i++;
    } else if (!argv[i].startsWith("-")) {
      fixture = argv[i];
    }
  }
  return { fixture, port };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: fixture JSON is untyped server state blob
export function loadFixture(name: string): any {
  const filePath = path.join(__dirname, "fixtures", `${name}.json`);
  return JSON.parse(fs.readFileSync(filePath, "utf-8"));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: fixture JSON is untyped server state blob
function findWorkspace(payload: any, workspaceId: string): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: fixture JSON is untyped server state blob
  return payload.appState?.workspaces?.find((w: any) => w.id === workspaceId) || null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: fixture JSON is untyped server state blob
function workspaceSessions(ws: any): any[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: fixture JSON is untyped server state blob
  return (ws.panels || []).map((p: any) => ({
    sessionId: `${ws.id}:${p.id}`,
    panelId: p.id,
    title: p.title,
    command: p.command,
    launch: p.launch,
    startup: p.startup,
    status: "running",
  }));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: fixture JSON is untyped server state blob
function setActiveWorkspace(payload: any, workspaceId: string): void {
  const ws = findWorkspace(payload, workspaceId);
  if (!ws) return;
  payload.appState.activeWorkspaceId = workspaceId;
  payload.appState.activeProjectId = workspaceId;
  payload.workspace = {
    workspace: ws,
    project: ws,
    sessions: workspaceSessions(ws),
  };
  if (payload.remoteClient) {
    payload.remoteClient.activeWorkspaceId = workspaceId;
    if (
      payload.remoteClient.activeSessionId &&
      !String(payload.remoteClient.activeSessionId).startsWith(`${workspaceId}:`)
    ) {
      payload.remoteClient.activeSessionId = "";
    }
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: fixture JSON is untyped server state blob
function ensureRemoteClient(payload: any): void {
  const activeProfileId = String(payload.appState?.activeProfileId || payload.appState?.profiles?.[0]?.id || "default");
  const activeWorkspaceId = String(payload.appState?.activeWorkspaceId || "");
  payload.remoteClient = {
    id: payload.remoteClient?.id || "mock-remote-client",
    profileId: payload.remoteClient?.profileId || activeProfileId,
    activeWorkspaceId: payload.remoteClient?.activeWorkspaceId || activeWorkspaceId,
    activeSessionId: payload.remoteClient?.activeSessionId || "",
    // Viewer-scoped grid (production injects it via registry.composePayload); the
    // slim remote core reads this, not the desktop-global appState.workspaceGrid.
    workspaceGrid: payload.remoteClient?.workspaceGrid ?? payload.appState?.workspaceGrid ?? null,
  };
}

export interface MockServerHandle {
  publishAttention(workspaceId: string, alerts: AttentionAlert[]): void;
  publishAutomationResult(run: AutomationRunFinished): void;
  port: number;
  token: string;
  url: string;
  wsUrl: string;
  browserUrl: string;
  sendTerminalData(sessionId: string, data: string): void;
  terminalSizes: Map<string, { cols: number; rows: number }>;
  /** Every `terminal:input` WS message received from clients, in arrival order. */
  terminalInputs: Array<{ sessionId: string; data: string; replyToSeq?: number; pointerArrival?: string }>;
  /** Every `terminal:submit` WS message (text + Enter as one operation), in arrival order. */
  terminalSubmits: Array<{ sessionId: string; text: string }>;
  /** Every `POST /api/review-git/start` body (refresh, push-and-publish, submit-review, ...), in arrival order. */
  reviewGitStarts: Array<Record<string, unknown>>;
  /** Project-wide GitLab pipeline reads issued by the CI/CD catalogue. */
  gitlabProjectPipelineRequests: Array<{ route: string; body: Record<string, unknown> }>;
  /** GitLab issue reads and writes made by the Issues pane. */
  gitlabIssueRequests: Array<{ route: string; body: Record<string, unknown> }>;
  /** GitLab merge-request discovery requests made by the inbox search/preview. */
  gitlabMergeRequestRequests: Array<{ route: string; body: Record<string, unknown> }>;
  /** Every `POST /api/agent-handoff/start` body, in arrival order. */
  agentHandoffStarts: StartAgentHandoffInput[];
  /** Push an `operation:finished` event to every client. */
  publishOperationFinished(event: OperationFinished): void;
  /** Replace `payload.operations` and broadcast the state. */
  publishOperations(operations: OperationsState): void;
  close(): Promise<void>;
}

interface MockGitLabIssue {
  [key: string]: unknown;
  projectId: number;
  iid: number;
  title?: string;
  description?: string;
  state?: string;
  labels?: string[];
  assignees?: Array<{ id: number }>;
  confidential?: boolean;
  updatedAt?: string;
}

export async function startMockServer({
  fixture = "empty-state",
  port = 0,
  fileContents = {},
  delayApiStateMs = 0,
  terminalOutput = {},
  terminalReplay = {},
  patchState,
  reviewGitResult,
  agentHandoffOptions,
}: {
  fixture?: string;
  port?: number;
  fileContents?: Record<string, string>;
  terminalOutput?: Record<string, string>;
  terminalReplay?: Record<string, string>;
  /**
   * Delay the GET /api/state response by N ms. Useful for tests that need
   * the WebSocket `state:updated` broadcast to arrive before the HTTP
   * bootstrap — handleBroadcastPayload only applies workspace UI state
   * (splitGroup, activeViewId restoration) when `payload.value` is still
   * unset, so a WS-first ordering is required to test split-layout
   * bootstrap behaviour.
   */
  delayApiStateMs?: number;
  /**
   * Mutate the cloned fixture payload before the server starts. Lets a single
   * fixture be reshaped per-test (e.g. flip a workspace's git `dirty` flag) so
   * tests don't need a near-duplicate fixture file on disk.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: fixture JSON is untyped server state blob
  patchState?: (_payload: any) => void;
  /**
   * Outcome of a review Git operation started through `POST /api/review-git/start`, like the runtime's one-event
   * contract: the route answers `{ operationId }` at once and a `review-git:operation` WS event carries the result
   * (or `{ error }` for a failed operation). Without it the operation succeeds with an empty result.
   */
  reviewGitResult?: (_start: Record<string, unknown>) => { result: unknown } | { error: string };
  /**
   * Answer of `POST /api/agent-handoff/options`, merged over the default: a Claude tab that can be asked, is idle,
   * with `claude` and `codex` installed and no other open agent tab.
   */
  agentHandoffOptions?: (_input: AgentHandoffOptionsInput) => Partial<AgentHandoffOptions>;
} = {}): Promise<MockServerHandle> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: fixture JSON is untyped server state blob
  const payload: any = JSON.parse(JSON.stringify(loadFixture(fixture)));
  patchState?.(payload);
  // Remote-mode frontend resolves activeProfileId from appState.windowSlots
  // (see resolveRemoteProfileId in src/stores/app.ts). Production fills slots
  // via normalizeWindowSlots in electron/backend/default-state.ts; mock-server
  // mirrors that minimal shape so the reduced payload from composePayload's
  // perspective is satisfied.
  if (!Array.isArray(payload?.appState?.windowSlots) || payload.appState.windowSlots.length === 0) {
    const activeProfileId = String(
      payload.appState?.activeProfileId || payload.appState?.profiles?.[0]?.id || "default",
    );
    payload.appState.windowSlots = [{ id: "mock-window-1", profileId: activeProfileId, windowIndex: 1 }];
  }
  ensureRemoteClient(payload);
  const TOKEN = "test-token";
  const sockets = new Set<WebSocket>();
  const terminalSizes = new Map<string, { cols: number; rows: number }>();
  const terminalInputs: Array<{ sessionId: string; data: string; replyToSeq?: number; pointerArrival?: string }> = [];
  const terminalSubmits: Array<{ sessionId: string; text: string }> = [];
  const reviewGitStarts: Array<Record<string, unknown>> = [];
  const agentHandoffStarts: StartAgentHandoffInput[] = [];
  const gitlabProjectPipelineRequests: Array<{ route: string; body: Record<string, unknown> }> = [];
  const gitlabIssueRequests: Array<{ route: string; body: Record<string, unknown> }> = [];
  const gitlabMergeRequestRequests: Array<{ route: string; body: Record<string, unknown> }> = [];
  // Per-socket detail interests (resource keys the client's mounted panes render)
  // so state broadcasts can push resource:invalidate the same way remote-server
  // does. Keyed by the WebSocket instance.
  const socketInterests = new Map<WebSocket, Set<string>>();
  // Per-socket negotiated protocol (2 = slim v2 core, 1 = legacy full payload).
  const socketProtocol = new Map<WebSocket, number>();
  const profileId = String(payload.remoteClient?.profileId || "default");

  // Monotonic broadcast revision. The app store's acceptCoreRevision gate applies
  // a remote snapshot only when its coreRevision is strictly newer than the last
  // applied one, so every state broadcast must bump this or the client drops it.
  let coreRevision = 1;

  /** Read the advertised state protocol from a request (header wins, then ?sp=). */
  function protocolFrom(u: URL, headers: http.IncomingHttpHeaders): number {
    const raw = headers["x-strideterm-state-protocol"];
    const fromHeader = Array.isArray(raw) ? raw[0] : raw;
    if (fromHeader) return Number(fromHeader) || 1;
    const sp = u.searchParams.get("sp");
    return sp ? Number(sp) || 1 : 1;
  }

  /**
   * The one response adapter — mirrors remote-server.ts adaptRemoteResponse so
   * the E2E client exercises the REAL slim-core contract, not a full desktop
   * payload. A v2 client receives the slim RemoteStateV2 core (or, for a nested
   * `{ payload, result }`, a core-in-envelope); a legacy client gets the full
   * payload unchanged. Small results (no state payload) pass through.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: fixture JSON is untyped server state blob
  function adaptForClient(body: any, protocol: number): any {
    const capabilities = selectCapabilities(capabilitiesArg(protocol), protocol);
    if (!servesRemoteCore(capabilities)) return body;
    const opts = { coreRevision, capabilities, profileId };
    if (looksLikeStatePayload(body)) return buildRemoteCore(syncRemoteClientView(body), opts);
    if (body && typeof body === "object" && looksLikeStatePayload(body.payload)) {
      return { ...body, payload: buildRemoteCore(syncRemoteClientView(body.payload), opts) };
    }
    return body;
  }

  // Mirror production's registry.composePayload: the remote core is viewer-scoped,
  // so the per-client `remoteClient.workspaceGrid` (and active workspace) — not the
  // desktop-global appState fields — is what buildRemoteCore reads. The mock has a
  // single viewer whose view IS the global appState, so refresh the viewer grid
  // from appState.workspaceGrid right before composing (grid mutations write
  // appState.workspaceGrid). Without this the slim core would carry no grid.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: fixture JSON is untyped server state blob
  function syncRemoteClientView(p: any): any {
    if (p?.remoteClient) {
      p.remoteClient.workspaceGrid = p.appState?.workspaceGrid ?? null;
      p.remoteClient.activeWorkspaceId =
        p.remoteClient.activeWorkspaceId || String(p.appState?.activeWorkspaceId || "");
    }
    return p;
  }

  // The real client always advertises the full capability set alongside sp=2;
  // an empty caps arg makes selectCapabilities imply the full set for protocol 2.
  function capabilitiesArg(protocol: number): string[] {
    return protocol >= REMOTE_STATE_PROTOCOL ? ["remote-core-v2", "resource-details-v1"] : [];
  }

  /** Map a detail GET route (+ query) to a resource key, mirroring the
   *  DETAIL_ROUTES table + detailEndpointFor client mapping. */
  function detailResourceKey(u: URL): string | null {
    switch (u.pathname) {
      case "/api/docker/detail":
        return "docker";
      case "/api/azure/inbox":
        return "azure-inbox";
      case "/api/github/inbox":
        return "github-inbox";
      case "/api/gitlab/inbox":
        return "gitlab-inbox";
      case "/api/gitea/inbox":
        return "gitea-inbox";
      case "/api/git/workspace-detail": {
        const id = u.searchParams.get("workspaceId");
        return id ? `git:${id}` : null;
      }
      case "/api/azure/pull-request-detail": {
        const k = u.searchParams.get("prKey");
        return k ? `azure-pr:${k}` : null;
      }
      case "/api/github/pull-request-detail": {
        const k = u.searchParams.get("prKey");
        return k ? `github-pr:${k}` : null;
      }
      case "/api/gitlab/pull-request-detail": {
        const k = u.searchParams.get("prKey");
        return k ? `gitlab-pr:${k}` : null;
      }
      case "/api/gitea/pull-request-detail": {
        const k = u.searchParams.get("prKey");
        return k ? `gitea-pr:${k}` : null;
      }
      // Authorised like the PR detail (prKey + profile); answered below from the fixture, not from the payload.
      case "/api/gitlab/job-log": {
        const k = u.searchParams.get("prKey");
        return k && /^\d+$/.test(u.searchParams.get("jobId") || "") ? `gitlab-pr:${k}` : null;
      }
      case "/api/review-bridge/pull-request": {
        const k = u.searchParams.get("prKey");
        return k ? `review-bridge:${k}` : null;
      }
      case "/api/review-bridge/agent-prompts":
        return "agent-prompts";
      default:
        return null;
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    const reqProtocol = protocolFrom(url, req.headers);

    // CORS for Vite dev server
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // API routes — accept any token or no token for testing
    if (url.pathname === "/api/state" && req.method === "GET") {
      const send = () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(adaptForClient(payload, reqProtocol)));
      };
      if (delayApiStateMs > 0) setTimeout(send, delayApiStateMs);
      else send();
      return;
    }

    // Approval audit-log backfill (useNotificationCapture) reads this on every
    // bootstrap. Answer with an empty trail — falling through to the Vite proxy
    // returns index.html, which the transport reports as an invalid JSON
    // response and the workspace hero turns into a remote-error banner.
    if (url.pathname === "/api/approvals/audit-log" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ entries: [], total: 0 }));
      return;
    }

    if (url.pathname === "/api/gitlab/review-history" && req.method === "POST") {
      let raw = "";
      req.on("data", (chunk: Buffer) => {
        raw += chunk;
      });
      req.on("end", () => {
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          // Return an unavailable result for malformed mock requests, matching the fail-closed UI path.
        }
        const state = body.previousHeadSha === "a".repeat(40) ? "verified" : "rewritten";
        const gitlabFixture = payload as {
          gitlab?: { pullRequests?: Record<string, { diffRefs?: { baseSha?: string } }> };
        };
        const diffRefs = gitlabFixture.gitlab?.pullRequests?.["gl-1:101:7"]?.diffRefs;
        const result = state === "verified" ? { state, mergeBaseSha: String(diffRefs?.baseSha || "") } : { state };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
      });
      return;
    }

    // Slim-core detail resources — on-demand, profile-authorized. Mirrors the
    // DETAIL_ROUTES table in remote-server.ts so a mounted pane's fetch resolves
    // against the real builders instead of falling through to the Vite proxy.
    if (req.method === "GET" && url.pathname.startsWith("/api/")) {
      const resourceKey = detailResourceKey(url);
      if (resourceKey) {
        if (!isKnownResourceKey(resourceKey)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Missing or invalid resource id" }));
          return;
        }
        if (!resourceProfileAuthorized(payload, profileId, resourceKey)) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Resource is not in your active profile" }));
          return;
        }
        if (url.pathname === "/api/gitlab/job-log") {
          // A fixture may carry `gitlabJobLogs: { "<prKey>#<jobId>": "<text>" }`; otherwise a stable stub.
          const prKey = url.searchParams.get("prKey") || "";
          const jobId = Number(url.searchParams.get("jobId"));
          const logs = ((payload as { gitlabJobLogs?: Record<string, string> }).gitlabJobLogs || {}) as Record<
            string,
            string
          >;
          const text = logs[`${prKey}#${jobId}`] ?? `Running job ${jobId} (mock)\nDone.\n`;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              prKey,
              jobId,
              projectId: Number(prKey.split(":").at(-2)) || 0,
              text,
              truncated: false,
              totalBytes: Buffer.byteLength(text),
              webUrl: "",
            }),
          );
          return;
        }
        const detail = buildResourceDetail(payload, profileId, resourceKey);
        res.writeHead(detail ? 200 : 404, { "Content-Type": "application/json" });
        res.end(JSON.stringify(detail ?? { error: "Resource not available yet" }));
        return;
      }
    }

    // Stateful POST handler — apply basic mutations and broadcast via WS
    if (req.method === "POST" && url.pathname.startsWith("/api/")) {
      let raw = "";
      req.on("data", (chunk: Buffer) => {
        raw += chunk;
      });
      req.on("error", () => {
        res.destroy();
      });
      req.on("end", () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: fixture JSON is untyped server state blob
        const body: any = raw ? JSON.parse(raw) : {};

        if (url.pathname === "/api/gitlab/pull-request-search" || url.pathname === "/api/gitlab/pull-request-lookup") {
          gitlabMergeRequestRequests.push({ route: url.pathname, body });
          const cfg = payload.__gitlabMergeRequestDiscovery || {};
          const items = (cfg.items || []) as Array<Record<string, unknown>>;
          const reference = String(body.reference || "").toLowerCase();
          let result: unknown;
          let statusCode = 200;
          if (url.pathname.endsWith("search")) {
            const query = String(body.query || "").toLowerCase();
            const state = String(body.state || "all");
            const found = items.filter((item) => {
              const stateMatches =
                state === "all" || (state === "opened" ? item.state === "open" : item.state === state);
              return stateMatches && `${item.title || ""} ${item.description || ""}`.toLowerCase().includes(query);
            });
            const page = Number(body.page || 1);
            result = {
              items: found.slice((page - 1) * 30, page * 30),
              partial: cfg.partial === true,
              ...(page * 30 < found.length ? { nextPage: page + 1 } : {}),
            };
          } else {
            const preview = (cfg.previews || []).find(
              (item: Record<string, unknown>) => String(item.webUrl || "").toLowerCase() === reference,
            );
            if (
              !preview ||
              (body.expectedProjectId !== undefined && preview.projectId !== body.expectedProjectId) ||
              (body.expectedIid !== undefined && preview.iid !== body.expectedIid) ||
              (body.expectedHeadSha &&
                String(preview.headSha || "").toLowerCase() !== String(body.expectedHeadSha).toLowerCase())
            ) {
              statusCode = 409;
              result = { error: "The merge request identity or revision changed." };
            } else {
              result = preview;
            }
          }
          res.writeHead(statusCode, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        }

        if (url.pathname.startsWith("/api/gitlab/issues/")) {
          gitlabIssueRequests.push({ route: url.pathname, body });
          const cfg = payload.__gitlabIssues || {};
          const issues = (cfg.issues || []) as MockGitLabIssue[];
          const issueByIid = (iid: number) =>
            issues.find(
              (item) => item.iid === iid && (body.projectId === undefined || item.projectId === Number(body.projectId)),
            );
          let result: unknown = { error: "Unknown mock GitLab issues route" };
          if (url.pathname.endsWith("/projects")) {
            const search = String(body.search || "").toLowerCase();
            const projects = (cfg.projects || []).filter(
              (item: { fullName: string }) => !search || item.fullName.toLowerCase().includes(search),
            );
            result = { projects, partial: cfg.projectsPartial === true };
          } else if (url.pathname.endsWith("/assignees")) {
            const search = String(body.search || "").toLowerCase();
            const assignees = (cfg.assignees || []).filter(
              (item: { name: string; username: string }) =>
                !search || `${item.name} ${item.username}`.toLowerCase().includes(search),
            );
            result = { assignees, partial: cfg.assigneesPartial === true };
          } else if (url.pathname.endsWith("/search")) {
            let found = issues.filter(
              (item) =>
                item.connectionId === body.connectionId &&
                (body.projectId === undefined || item.projectId === Number(body.projectId)),
            );
            if (body.state && body.state !== "all") found = found.filter((item) => item.state === body.state);
            if (body.search) {
              const query = String(body.search).toLowerCase();
              found = found.filter((item) =>
                `${item.title || ""} ${item.description || ""}`.toLowerCase().includes(query),
              );
            }
            if (body.ref) {
              const connection = payload.gitlab?.connections?.find(
                (item: { id: string }) => item.id === body.connectionId,
              );
              found = found.filter(
                (item) =>
                  parseGitLabIssueReference(
                    String(body.ref),
                    String(connection?.hostUrl || ""),
                    String(item.project || ""),
                  ) === item.iid,
              );
            }
            if (Array.isArray(body.labels) && body.labels.length)
              found = found.filter((item) => body.labels.every((label: string) => (item.labels || []).includes(label)));
            if (body.assigneeId)
              found = found.filter((item) =>
                (item.assignees || []).some((assignee: { id: number }) => assignee.id === Number(body.assigneeId)),
              );
            if (body.confidential !== undefined)
              found = found.filter((item) => item.confidential === body.confidential);
            const page = Number(body.page || 1);
            result = {
              issues: found.slice((page - 1) * 20, page * 20),
              partial: cfg.issuesPartial === true,
              ...(page * 20 < found.length ? { nextPage: page + 1 } : {}),
            };
          } else if (url.pathname.endsWith("/detail")) {
            const issue = issueByIid(Number(body.iid));
            result = {
              issue: issue || {},
              notes: cfg.notes?.[String(body.iid)] || [],
              notesPartial: cfg.notesPartial === true,
            };
          } else if (url.pathname.endsWith("/create")) {
            const iid = Math.max(0, ...issues.map((item) => Number(item.iid) || 0)) + 1;
            const project = (cfg.projects || []).find((item: { id: number }) => item.id === Number(body.projectId));
            const issue = {
              provider: "gitlab",
              connectionId: body.connectionId,
              projectId: Number(body.projectId),
              project: project?.fullName || "acme/payments",
              id: 7000 + iid,
              iid,
              title: String(body.title || ""),
              description: String(body.description || ""),
              state: "opened",
              webUrl: `${project?.webUrl || "https://gitlab.example.test/acme/payments"}/-/issues/${iid}`,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              author: "Morgan Lee",
              assignees: (body.assigneeIds || []).map((id: number) => ({
                id,
                username: `user${id}`,
                name: `User ${id}`,
              })),
              labels: body.labels || [],
              confidential: body.confidential === true,
              permissions: { edit: true, comment: true, assign: true, label: true, close: true, reopen: true },
            };
            issues.unshift(issue);
            result = { issue };
          } else if (url.pathname.endsWith("/update")) {
            const issue = issueByIid(Number(body.iid));
            if (issue) {
              for (const field of ["title", "description", "labels", "confidential"] as const)
                if (body[field] !== undefined) issue[field] = body[field];
              if (body.assigneeIds !== undefined)
                issue.assignees = body.assigneeIds.map((id: number) => ({
                  id,
                  username: `user${id}`,
                  name: `User ${id}`,
                }));
              issue.updatedAt = new Date().toISOString();
            }
            result = { issue: issue || {} };
          } else if (url.pathname.endsWith("/comment")) {
            const issue = issueByIid(Number(body.iid));
            const notes = cfg.notes || (cfg.notes = {});
            const issueNotes = notes[String(body.iid)] || (notes[String(body.iid)] = []);
            const note = {
              id: 9000 + issueNotes.length,
              author: "Morgan Lee",
              body: String(body.body || ""),
              createdAt: new Date().toISOString(),
              system: false,
              internal: body.internal === true,
            };
            issueNotes.push(note);
            if (issue) issue.updatedAt = new Date().toISOString();
            result = { issue: issue || {}, note };
          } else if (url.pathname.endsWith("/status")) {
            const issue = issueByIid(Number(body.iid));
            if (issue) {
              issue.state = body.action === "close" ? "closed" : "opened";
              issue.updatedAt = new Date().toISOString();
            }
            result = { issue: issue || {} };
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        }

        if (url.pathname.startsWith("/api/gitlab/project-pipelines/")) {
          gitlabProjectPipelineRequests.push({ route: url.pathname, body });
          const cfg = payload.__gitlabProjectPipelines || {};
          let result: unknown = { error: "Unknown mock project-pipeline route" };
          if (url.pathname.endsWith("/projects")) {
            const search = String(body.search || "").toLowerCase();
            const projects = (cfg.projects || []).filter(
              (item: { fullName: string }) => !search || item.fullName.toLowerCase().includes(search),
            );
            result = { projects, partial: cfg.projectsPartial === true };
          } else if (url.pathname.endsWith("/list")) {
            const projectId = Number(body.projectId);
            let items = (cfg.pipelines || []).filter(
              (item: { project_id?: number }) => item.project_id === undefined || item.project_id === projectId,
            );
            if (body.ref) items = items.filter((item: { ref: string }) => item.ref === body.ref);
            if (body.status) items = items.filter((item: { status: string }) => item.status === body.status);
            result = {
              project: {
                id: projectId,
                path: (cfg.projects || []).find((item: { id: number }) => item.id === projectId)?.fullName || "",
              },
              items,
              partial: cfg.pipelinesPartial === true,
            };
          } else if (url.pathname.endsWith("/detail")) {
            const pipeline = (cfg.pipelines || []).find((item: { id: number }) => item.id === Number(body.pipelineId));
            result = {
              pipeline: pipeline || {},
              jobs: {
                items: (cfg.jobs || []).filter(
                  (item: { pipeline_id: number }) => item.pipeline_id === Number(body.pipelineId),
                ),
                partial: cfg.jobsPartial === true,
              },
            };
          } else if (url.pathname.endsWith("/refs")) {
            result = { refs: cfg.refs || [], partial: cfg.refsPartial === true };
          } else if (url.pathname.endsWith("/job-log")) {
            const job = (cfg.jobs || []).find((item: { id: number }) => item.id === Number(body.jobId));
            const text = cfg.jobLogs?.[String(body.jobId)] || `Job ${job?.name || body.jobId} (mock)\nDone.\n`;
            result = {
              jobId: Number(body.jobId),
              projectId: Number(body.projectId),
              pipelineId: Number(body.pipelineId),
              text,
              truncated: false,
              totalBytes: Buffer.byteLength(text),
            };
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        }

        if (url.pathname === "/api/attention/clear-session") {
          const buckets = Object.values(payload.attention?.byWorkspace || {}) as Array<{
            alerts: AttentionAlert[];
            count: number;
            latestAt: string | null;
          }>;
          for (const bucket of buckets) {
            const remaining = bucket.alerts.filter(
              (alert) =>
                alert.sessionId !== body.sessionId || (body.expectedAlertId && alert.alertId !== body.expectedAlertId),
            );
            if (remaining.length === bucket.alerts.length) continue;
            bucket.alerts = remaining;
            bucket.count = remaining.length;
            bucket.latestAt = remaining[0]?.at ?? null;
            broadcastState();
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(adaptForClient(payload, reqProtocol)));
          return;
        }

        if (url.pathname === "/api/sidebar-notes/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ global: [], workspace: [] }));
          return;
        }
        if (url.pathname === "/api/sidebar-notes/installation/get") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              installationName: "Mock installation",
              note: { id: "global", text: "", revision: 0, canUndo: false },
            }),
          );
          return;
        }

        if (url.pathname === AGENT_HANDOFF_OPTIONS_ROUTE) {
          const options: AgentHandoffOptions = {
            sessionId: String(body.sessionId),
            provider: "claude",
            ownAccount: false,
            canAsk: true,
            working: false,
            installed: ["claude", "codex"],
            openTabs: [],
            ...agentHandoffOptions?.(body),
          };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(options));
          return;
        }
        // Like the runtime: answers at once with an operation id. Tests publish the outcome themselves.
        if (url.pathname === START_AGENT_HANDOFF_ROUTE) {
          agentHandoffStarts.push(body);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              started: true,
              operationId: `mock-handoff-${agentHandoffStarts.length}`,
              replayed: false,
            }),
          );
          return;
        }

        // Review Git operations answer at once with an operation id; the outcome travels as a WS event.
        if (url.pathname === "/api/review-git/start") {
          reviewGitStarts.push(body);
          const operationId = `mock-op-${reviewGitStarts.length}`;
          const outcome = reviewGitResult?.(body) ?? { result: {} };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ operationId }));
          const now = new Date().toISOString();
          const event = {
            operationId,
            profileId,
            workspaceId: String(body.workspaceId || "mock-workspace"),
            kind: String(body.kind || "refresh"),
            source: "ui",
            state: "error" in outcome ? "failed" : "succeeded",
            startedAt: now,
            finishedAt: now,
            ...("error" in outcome ? { error: outcome.error } : { result: outcome.result }),
          };
          setTimeout(() => {
            for (const ws of sockets) {
              if (ws.readyState === WebSocket.OPEN)
                ws.send(JSON.stringify({ type: "review-git:operation", payload: event }));
            }
          }, 20);
          return;
        }

        // Provider audit logs (Activity Log tab). A fixture may carry `__auditEntries`; stats are derived from them.
        if (url.pathname.endsWith("/audit-log/query") || url.pathname.endsWith("/audit-log/stats")) {
          const entries: Array<{ success?: boolean; category?: string; durationMs?: number }> =
            payload.__auditEntries || [];
          res.writeHead(200, { "Content-Type": "application/json" });
          if (url.pathname.endsWith("/query")) {
            res.end(JSON.stringify({ entries, total: entries.length }));
            return;
          }
          const ok = entries.filter((e) => e.success !== false).length;
          res.end(
            JSON.stringify({
              total: entries.length,
              successCount: ok,
              errorCount: entries.length - ok,
              readCount: entries.filter((e) => e.category === "read").length,
              writeCount: entries.filter((e) => e.category === "write").length,
              avgDurationMs: entries.length
                ? Math.round(entries.reduce((sum, e) => sum + (e.durationMs || 0), 0) / entries.length)
                : 0,
            }),
          );
          return;
        }

        // GitLab Quick Fix pickers. A fixture may carry `__gitlabQuickFix: { repositories, branches, partial }`; the
        // project list is searched on the "server" (`search`) and reports `partial` until a search narrows it.
        if (
          url.pathname === "/api/gitlab/quickfix/list-repos" ||
          url.pathname === "/api/gitlab/quickfix/list-branches"
        ) {
          const cfg = payload.__gitlabQuickFix || {};
          res.writeHead(200, { "Content-Type": "application/json" });
          if (url.pathname.endsWith("list-branches")) {
            res.end(JSON.stringify({ branches: cfg.branches || ["main"] }));
            return;
          }
          const search = String(body.search || "").toLowerCase();
          const repositories = (cfg.repositories || []).filter(
            (repo: { fullName: string }) => !search || repo.fullName.toLowerCase().includes(search),
          );
          res.end(JSON.stringify({ repositories, ...(cfg.partial && !search ? { partial: true } : {}) }));
          return;
        }

        // Workspace activation — switch active workspace and rebuild workspace view
        if (url.pathname.endsWith("/workspace/activate") || url.pathname.endsWith("/project/activate")) {
          const wsId = body.workspaceId || body.projectId;
          if (wsId) {
            setActiveWorkspace(payload, String(wsId));
          }
          broadcastState();
        }

        // Session activation — preserve the requested agent view in the returned snapshot.
        if (url.pathname.endsWith("/session/activate") && body.workspaceId && body.sessionId) {
          const workspace = findWorkspace(payload, String(body.workspaceId));
          const panel = workspace?.panels?.find(
            (item: { id: string }) => `${workspace.id}:${item.id}` === body.sessionId,
          );
          if (panel) {
            workspace.activePanelId = panel.id;
            workspace.activeViewId = body.sessionId;
            setActiveWorkspace(payload, workspace.id);
            if (payload.remoteClient) payload.remoteClient.activeSessionId = body.sessionId;
            broadcastState();
          }
        }

        // Workspace save — replace the stored workspace and rebuild the active view's sessions
        if (url.pathname.endsWith("/workspace/save") && body.workspace?.id) {
          const list = payload.appState.workspaces;
          const index = list.findIndex((w: { id: string }) => w.id === body.workspace.id);
          if (index >= 0) list[index] = body.workspace;
          else list.push(body.workspace);
          if (String(payload.appState.activeWorkspaceId) === body.workspace.id) {
            setActiveWorkspace(payload, body.workspace.id);
          }
          broadcastState();
        }

        if (url.pathname.endsWith("/settings/update") && body.settings) {
          const { tabTemplates, tabTemplatesBase, externalPathOpener, notifications, ssh, git, ...patch } =
            body.settings;
          if (Array.isArray(tabTemplates)) {
            payload.appState.tabTemplates = Array.isArray(tabTemplatesBase)
              ? rebaseTabTemplates(payload.appState.tabTemplates || [], tabTemplatesBase, tabTemplates)
              : tabTemplates;
          }
          const settings = payload.appState.settings;
          Object.assign(settings, patch);
          if (externalPathOpener) {
            settings.externalPathOpener = { ...settings.externalPathOpener, ...externalPathOpener };
          }
          if (notifications) settings.notifications = { ...settings.notifications, ...notifications };
          if (ssh) settings.ssh = { ...settings.ssh, ...ssh };
          if (git) settings.git = { ...settings.git, ...git, ui: { ...settings.git?.ui, ...git.ui } };
          broadcastState();
        }

        if (url.pathname.endsWith("/workspace-grid/enable")) {
          const layout = String(body.layout || "");
          const cellWorkspaceIds = normalizeWorkspaceGridIds(layout, body.workspaceIds);
          if (cellWorkspaceIds) {
            payload.appState.workspaceGrid = { layout, cellWorkspaceIds };
            broadcastState();
          }
        }

        if (url.pathname.endsWith("/workspace-grid/disable")) {
          payload.appState.workspaceGrid = null;
          broadcastState();
        }

        if (url.pathname.endsWith("/workspace-grid/set-layout")) {
          const layout = String(body.layout || "");
          const cellWorkspaceIds = compactWorkspaceGridIds(layout, payload.appState.workspaceGrid?.cellWorkspaceIds);
          if (payload.appState.workspaceGrid && cellWorkspaceIds) {
            payload.appState.workspaceGrid.layout = layout;
            payload.appState.workspaceGrid.cellWorkspaceIds = cellWorkspaceIds;
            broadcastState();
          }
        }

        if (url.pathname.endsWith("/workspace-grid/set-cell")) {
          const grid = payload.appState.workspaceGrid;
          const cellIndex = Number(body.cellIndex);
          if (grid && Number.isInteger(cellIndex) && cellIndex >= 0 && cellIndex < grid.cellWorkspaceIds.length) {
            const workspaceId = body.workspaceId ?? null;
            if (workspaceId) {
              const existing = grid.cellWorkspaceIds.indexOf(workspaceId);
              if (existing >= 0 && existing !== cellIndex) grid.cellWorkspaceIds[existing] = null;
            }
            grid.cellWorkspaceIds[cellIndex] = workspaceId;
            if (grid.cellWorkspaceIds.every((id: string | null) => id === null)) payload.appState.workspaceGrid = null;
            broadcastState();
          }
        }

        if (url.pathname.endsWith("/workspace-grid/swap-cells")) {
          const grid = payload.appState.workspaceGrid;
          const a = Number(body.a);
          const b = Number(body.b);
          const ids = grid?.cellWorkspaceIds;
          if (
            ids &&
            Number.isInteger(a) &&
            Number.isInteger(b) &&
            a >= 0 &&
            b >= 0 &&
            a < ids.length &&
            b < ids.length &&
            a !== b
          ) {
            const tmp = ids[a];
            ids[a] = ids[b];
            ids[b] = tmp;
            broadcastState();
          }
        }

        // --- Git stash endpoints (data-driven from the fixture's __stash blob) ---
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: fixture JSON is untyped server state blob
        const stash: any = (payload.__stash ||= { list: [], files: {}, diff: {} });
        if (url.pathname.endsWith("/git/stash-list")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, stashes: stash.list, summary: `${stash.list.length} stash(es)` }));
          return;
        }
        if (url.pathname.endsWith("/git/stash-files")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, files: stash.files[body.ref] || [], baseCommit: "", summary: "" }));
          return;
        }
        if (url.pathname.endsWith("/git/stash-file-diff")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              language: "typescript",
              leftLabel: "base",
              rightLabel: body.ref,
              ...stash.diff,
            }),
          );
          return;
        }
        if (url.pathname.endsWith("/git/stash-export")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              patch: "# strideterm-stash-patch v1\ndiff --git a/x b/x\n",
              suggestedFilename: "stash-0.patch",
              summary: "ok",
            }),
          );
          return;
        }
        if (url.pathname.endsWith("/git/stash-drop") || url.pathname.endsWith("/git/stash-pop")) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT
          stash.list = stash.list.filter((e: any) => e.ref !== body.ref);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ payload, result: { ok: true, summary: "Stash removed.", warnings: [], conflicts: [] } }),
          );
          return;
        }
        // Prepend a new entry to the stash stack (re-indexing the rest), used by
        // both "New stash…" (POST /git/stash) and patch import.
        const prependStash = (customMessage: string, branch: string) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT
          const shifted = stash.list.map((e: any, i: number) => ({ ...e, index: i + 1, ref: `stash@{${i + 1}}` }));
          stash.list = [
            {
              index: 0,
              ref: "stash@{0}",
              date: new Date().toISOString(),
              author: "Tester",
              branch,
              baseCommit: "",
              baseSubject: "",
              message: customMessage ? `On ${branch}: ${customMessage}` : `WIP on ${branch}`,
              customMessage,
              isWipDefault: !customMessage,
              fileCount: 1,
            },
            ...shifted,
          ];
        };
        if (url.pathname.endsWith("/git/stash")) {
          const ws = payload.git?.workspaces?.[body.workspaceId];
          prependStash(String(body.message || ""), String(ws?.branch || "master"));
          // Creating a stash cleans the working tree.
          if (ws) {
            ws.dirty = false;
            ws.dirtyCount = 0;
            ws.stashCount = stash.list.length;
          }
          broadcastState();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              payload,
              result: { ok: true, summary: "Saved working directory.", warnings: [], conflicts: [] },
            }),
          );
          return;
        }
        if (url.pathname.endsWith("/git/stash-import")) {
          const ws = payload.git?.workspaces?.[body.workspaceId];
          prependStash(String(body.message || "Imported stash"), String(ws?.branch || "master"));
          if (ws) ws.stashCount = stash.list.length;
          broadcastState();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ payload, result: { ok: true, summary: "Imported.", warnings: [], conflicts: [] } }));
          return;
        }
        if (url.pathname.endsWith("/git/stash-apply")) {
          // Applying a stash drops its changes into the working tree, dirtying it.
          const ws = payload.git?.workspaces?.[body.workspaceId];
          if (ws) {
            ws.dirty = true;
            ws.dirtyCount = (ws.dirtyCount || 0) + 1;
          }
          broadcastState();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ payload, result: { ok: true, summary: "Applied.", warnings: [], conflicts: [] } }));
          return;
        }
        if (url.pathname.endsWith("/git/stash-branch")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ payload, result: { ok: true, summary: "Done.", warnings: [], conflicts: [] } }));
          return;
        }

        if (url.pathname.endsWith("/file/git-diff") && payload.__fileGitDiff) {
          const relativePath = String(body.relativePath || "file.txt");
          const fixtureDiffs = payload.__fileGitDiff || {};
          const configured = fixtureDiffs[relativePath];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify(
              configured || {
                ok: true,
                language: relativePath.endsWith(".ts") ? "typescript" : "plaintext",
                leftLabel: "HEAD",
                rightLabel: body.source === "staged" ? "Index" : "Working Tree",
                leftContent: `// before: ${relativePath}\nexport const value = "old";\n`,
                rightContent: `// after: ${relativePath}\nexport const value = "new";\n`,
              },
            ),
          );
          return;
        }

        if (url.pathname.endsWith("/git/diff-preview")) {
          const relativePath = String(body.path || "file.txt");
          const fixtureDiffs = payload.__fileGitDiff || {};
          const configured = fixtureDiffs[relativePath];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify(
              configured || {
                ok: true,
                language: relativePath.endsWith(".ts") ? "typescript" : "plaintext",
                leftLabel: "HEAD",
                rightLabel: body.scope === "staged" ? "Index" : "Working Tree",
                leftContent: `// before: ${relativePath}\nexport const value = "old";\n`,
                rightContent: `// after: ${relativePath}\nexport const value = "new";\n`,
              },
            ),
          );
          return;
        }

        // File read — return injected content if available
        if (url.pathname.endsWith("/file/read") && body.relativePath !== undefined) {
          const content = fileContents[body.relativePath] ?? "";
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ content }));
          return;
        }

        // Task recovery answers the typed RecoveryResult contract: one outcome
        // per REQUESTED id, so the renderer can tell a settled decision from a
        // response it could not read (V5 review, §"P2 — recovery kontrakt
        // končí před transportní hranicí"). A body without outcomes is a
        // protocol failure there, not a silent success — which is exactly why
        // this route cannot fall through to the generic payload echo.
        if (url.pathname.endsWith("/task-recovery/resolve")) {
          const decisions = (body.decisions || {}) as Record<string, string>;
          const outcomes: Record<string, string> = {};
          for (const [workspaceId, decision] of Object.entries(decisions)) {
            outcomes[workspaceId] = decision === "skip" ? "skipped" : decision === "fresh" ? "fresh" : "continued";
          }
          // The fixture's candidate list is deliberately left alone (and no
          // broadcast is sent): each test in the suite shares one server and
          // starts from the same two candidates. The renderer trims its own
          // list from these outcomes, which is what the dialog's advance and
          // close behaviour is driven by.
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, outcomes }));
          return;
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        // Navigation mutations (activate/save/reorder/grid/settings) fall through
        // here and the client ADOPTS the response — so a v2 client must receive
        // the slim core, never the full desktop payload (matches remote-server's
        // adaptRemoteResponse). Refresh/domain mutations are discarded client-side.
        res.end(JSON.stringify(adaptForClient(payload, reqProtocol)));
      });
      return;
    }

    // Proxy everything else to Vite dev server
    const proxyReq = http.request(
      `${VITE_ORIGIN}${req.url}`,
      {
        method: req.method,
        headers: { ...req.headers, host: new URL(VITE_ORIGIN).host },
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode!, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on("error", () => {
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end("Vite dev server unavailable. Start it with: npm run dev:web");
    });
    req.pipe(proxyReq);
  });

  // WebSocket — send initial state on connection
  const wss = new WebSocketServer({ noServer: true });

  /** Push a fresh state snapshot to every socket in its negotiated shape (slim
   *  v2 core or full legacy payload), bumping the broadcast revision so the
   *  client's acceptCoreRevision gate applies it. Then re-invalidate each
   *  socket's interested detail resources so mounted panes stay current. */
  function broadcastState(): void {
    coreRevision += 1;
    for (const ws of sockets) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const proto = socketProtocol.get(ws) ?? REMOTE_STATE_PROTOCOL;
      ws.send(JSON.stringify({ type: "state:updated", payload: adaptForClient(payload, proto) }));
      pushInvalidations(ws);
    }
  }

  /** Tell one socket that each of its interested detail resources may have
   *  changed (revision derived from the payload). The client refetches only when
   *  its cached revision is stale — mirrors remote-server's invalidation push. */
  function pushInvalidations(ws: WebSocket): void {
    const interests = socketInterests.get(ws);
    if (!interests || ws.readyState !== WebSocket.OPEN) return;
    for (const resource of interests) {
      ws.send(
        JSON.stringify({
          type: "resource:invalidate",
          payload: { resource, revision: resourceRevision(payload, resource) },
        }),
      );
    }
  }

  function sendTerminalOutput(ws: WebSocket): void {
    for (const [sessionId, data] of Object.entries(terminalReplay)) {
      ws.send(JSON.stringify({ type: "terminal:replay", payload: { sessionId, data, throughSeq: 1 } }));
    }
    for (const [sessionId, data] of Object.entries(terminalOutput)) {
      ws.send(JSON.stringify({ type: "terminal:data", payload: { sessionId, data, seq: 2 } }));
    }
  }

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://localhost");
    if (url.pathname === "/ws") {
      const wsProtocol = protocolFrom(url, req.headers);
      wss.handleUpgrade(req, socket as import("node:net").Socket, head, (ws) => {
        sockets.add(ws);
        socketProtocol.set(ws, wsProtocol);
        ws.on("close", () => {
          sockets.delete(ws);
          socketProtocol.delete(ws);
          socketInterests.delete(ws);
        });
        // Record terminal input so tests can assert what the frontend wrote
        // to a PTY (real remote-server forwards these to the runtime), and track
        // detail-resource interests so we can push resource:invalidate.
        ws.on("message", (raw) => {
          try {
            const msg = JSON.parse(String(raw));
            if (msg?.type === "terminal:input" && typeof msg.sessionId === "string") {
              terminalInputs.push({
                sessionId: msg.sessionId,
                data: String(msg.data ?? ""),
                ...(typeof msg.replyToSeq === "number" ? { replyToSeq: msg.replyToSeq } : {}),
                ...(typeof msg.pointerArrival === "string" ? { pointerArrival: msg.pointerArrival } : {}),
              });
            } else if (msg?.type === "terminal:resize") {
              terminalSizes.set(msg.sessionId, { cols: msg.cols, rows: msg.rows });
            } else if (msg?.type === "terminal:submit" && typeof msg.sessionId === "string") {
              terminalSubmits.push({ sessionId: msg.sessionId, text: String(msg.text ?? "") });
            } else if (msg?.type === "resource:interest" && Array.isArray(msg.resources)) {
              const interests = new Set<string>(
                msg.resources.filter((r: unknown): r is string => typeof r === "string"),
              );
              socketInterests.set(ws, interests);
              // Immediately invalidate the newly-interested resources so the
              // client fetches their detail (matches remote-server behaviour).
              pushInvalidations(ws);
            } else if (msg?.type === "state:sync") {
              // Bootstrap→WS handoff: if the client's revision is behind, send it
              // the current core. In tests state rarely moves in that window, so
              // this is usually a no-op.
              if (typeof msg.rev === "number" && msg.rev < coreRevision && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: "state:updated", payload: adaptForClient(payload, wsProtocol) }));
              }
            }
          } catch {
            // Non-JSON frames are not part of the app protocol — ignore.
          }
        });
        ws.send(JSON.stringify({ type: "state:updated", payload: adaptForClient(payload, wsProtocol) }));
        sendTerminalOutput(ws);
      });
      return;
    }
    // Proxy Vite HMR WebSocket and other non-app WS connections
    const viteUrl = new URL(VITE_ORIGIN);
    const proxyReq = http.request({
      hostname: viteUrl.hostname,
      port: viteUrl.port,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: viteUrl.host },
    });
    // Node stops watching an upgraded socket for errors, and a closing page
    // resets the HMR socket. Without these listeners that ECONNRESET is an
    // uncaught exception that fails whichever test happens to be running.
    socket.on("error", () => socket.destroy());
    proxyReq.on("upgrade", (proxyRes, proxySocket, proxyHead) => {
      proxySocket.on("error", () => socket.destroy());
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\n` +
          Object.entries(proxyRes.headers)
            .map(([k, v]) => `${k}: ${v}`)
            .join("\r\n") +
          "\r\n\r\n",
      );
      if (proxyHead.length) socket.write(proxyHead);
      (proxySocket as NodeJS.ReadWriteStream).pipe(socket as unknown as NodeJS.WritableStream);
      (socket as NodeJS.ReadableStream).pipe(proxySocket as unknown as NodeJS.WritableStream);
    });
    proxyReq.on("error", () => {
      socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      socket.destroy();
    });
    proxyReq.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const actualPort = (server.address() as import("node:net").AddressInfo).port;
  return {
    port: actualPort,
    token: TOKEN,
    url: `http://127.0.0.1:${actualPort}`,
    wsUrl: `ws://127.0.0.1:${actualPort}/ws?token=${TOKEN}`,
    browserUrl: `http://127.0.0.1:${actualPort}/?token=${TOKEN}`,
    sendTerminalData(sessionId, data) {
      for (const ws of sockets) ws.send(JSON.stringify({ type: "terminal:data", payload: { sessionId, data } }));
    },
    terminalSizes,
    terminalInputs,
    terminalSubmits,
    reviewGitStarts,
    agentHandoffStarts,
    publishOperationFinished(event) {
      for (const ws of sockets) {
        if (ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({ type: OPERATION_FINISHED_CHANNEL, payload: event }));
      }
    },
    publishOperations(operations) {
      payload.operations = operations;
      broadcastState();
    },
    gitlabProjectPipelineRequests,
    gitlabIssueRequests,
    gitlabMergeRequestRequests,
    publishAutomationResult(run) {
      for (const ws of sockets) {
        if (ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({ type: AUTOMATION_RUN_FINISHED_CHANNEL, payload: run }));
      }
    },
    publishAttention(workspaceId, alerts) {
      payload.attention.byWorkspace[workspaceId] = {
        count: alerts.length,
        latestAt: alerts.at(-1)?.at ?? null,
        alerts,
      };
      broadcastState();
    },
    async close() {
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// CLI entry point
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { fixture, port } = parseArgs(process.argv);
  const srv = await startMockServer({ fixture, port });
  console.log(`Mock server ready: ${srv.url} (fixture: ${fixture})`);
  console.log(`Browser URL: ${srv.browserUrl}`);
  process.on("SIGINT", async () => {
    await srv.close();
    process.exit(0);
  });
}
