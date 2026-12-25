import { getLogger, createAuditLogger } from "./logger.js";
import type { createRemoteSessionRegistry } from "./remote-session-registry.js";
import {
  type Runtime,
  type MobileSessionRecord,
  SOCKET_HARD_CEILING_BYTES,
  remoteSshFilePromptOwner,
  isDesktopPrivateSshSession,
  MAX_SUBSCRIBED_SESSIONS,
  SESSION_COOKIE_NAME,
  buildSessionCookieAttrs,
  SOCKET_STALL_THRESHOLD_BYTES,
} from "./remote-server-support.js";
import type { RemoteClientRegistry } from "./remote-client-registry.js";
import { WebSocketServer } from "ws";
import type { IncomingMessage } from "node:http";
import {
  makeStateCoalescer,
  createRemoteTelemetry,
  terminalBackpressureDecision,
  socketStallDecision,
  drainTelemetryTransition,
} from "./remote-telemetry.js";
import { randomUUID } from "node:crypto";
import { remoteSessionRef, getSessionFromRequest } from "./remote-http-io.js";
import {
  adaptRemoteResponse,
  requestProtocol,
  requestCapabilities,
  requestBootstrapRevision,
} from "./remote-response-adapter.js";
import {
  selectCapabilities,
  isKnownResourceKey,
  resourceProfileAuthorized,
  resourceRevision,
  REMOTE_STATE_PROTOCOL,
  servesRemoteCore,
} from "./remote-core.js";
import { remoteViewerId } from "./viewer-id.js";
import type { TerminalReplayUpdate } from "./terminal-replay-buffer.js";
import {
  wsGitInterestSchema,
  wsTerminalInputSchema,
  wsTerminalSubmitSchema,
  wsTerminalResizeSchema,
  wsDockerShellWriteSchema,
  wsDockerShellResizeSchema,
  wsTerminalSubscribeSchema,
  wsClientTerminalTimingSchema,
  wsResourceInterestSchema,
} from "./ipc-schemas.js";
import { loggedPath } from "./remote-api-routes.js";
import { isTerminalReply } from "../shared/terminal-input.js";
import { cancelFileSearch } from "./file-search.js";
import { NOTIFICATION_TARGET_REMOVED_CHANNEL } from "../shared/notification-lifecycle.js";
import { APPROVAL_RECORDED_CHANNEL } from "../shared/approval-events.js";
import { AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL } from "../shared/azure-closed-pr-cleanup-events.js";
import { CLOSED_PR_CLEANUP_FINISHED_CHANNEL } from "../shared/closed-pr-cleanup-events.js";
import { AUTOMATION_RUN_FINISHED_CHANNEL } from "../shared/automation-events-channel.js";
import { OPERATION_FINISHED_CHANNEL } from "../shared/operation-events.js";
import { REVIEW_GIT_OPERATION_CHANNEL } from "../shared/review-git-events.js";
import { SSH_FILE_TRANSFER_PROGRESS_CHANNEL, SSH_FILE_TRANSFER_FINISHED_CHANNEL } from "../shared/ssh-file-events.js";

const log = getLogger("remote-server");

type Sessions = ReturnType<typeof createRemoteSessionRegistry>;

export interface RemoteSocketHubCtx {
  runtime: Runtime;
  audit: ReturnType<typeof createAuditLogger>;
  registry: RemoteClientRegistry;
  activeSessions: Map<string, MobileSessionRecord>;
  serverState: {
    closing: boolean;
    coreRevision: number;
    congestionTerminateCount: number;
    cachedWorkspaceProfiles: Map<string, string>;
  };
  wss: WebSocketServer;
  sockets: Set<import("ws").WebSocket>;
  socketSession: WeakMap<import("ws").WebSocket, string>;
  socketIdentitySession: WeakMap<import("ws").WebSocket, string>;
  phoneSockets: WeakSet<import("ws").WebSocket>;
  isLoopbackOrigin: boolean;
  isPeerOrigin: boolean;
  isAuxiliaryOrigin: boolean;
  relayGuardPassed: Sessions["relayGuardPassed"];
  isAuthorized: Sessions["isAuthorized"];
  sessionIdForRequest: Sessions["sessionIdForRequest"];
  publishMobileSessions: Sessions["publishMobileSessions"];
  touchMobileSession: Sessions["touchMobileSession"];
  recordMobileTerminalInput: Sessions["recordMobileTerminalInput"];
  isTemporarilyPausedSession: (sessionId: string | null | undefined) => boolean;
  failedAuthentication: (request: IncomingMessage, kind: "token" | "ticket" | "api" | "ws", path?: string) => boolean;
  congestionCloseGraceMs: number;
  socketStallGraceMs: number;
  socketStallSweepMs: number;
  socketBufferedAmount: (socket: import("ws").WebSocket) => number;
  wsHeartbeatIntervalMs: number;
  wsHeartbeatMaxMissed: number;
}

export function createRemoteSocketHub(ctx: RemoteSocketHubCtx) {
  const {
    runtime,
    audit,
    registry,
    activeSessions,
    serverState,
    wss,
    sockets,
    socketSession,
    socketIdentitySession,
    phoneSockets,
    isLoopbackOrigin,
    isPeerOrigin,
    isAuxiliaryOrigin,
    relayGuardPassed,
    isAuthorized,
    sessionIdForRequest,
    publishMobileSessions,
    touchMobileSession,
    recordMobileTerminalInput,
    isTemporarilyPausedSession,
    failedAuthentication,
    congestionCloseGraceMs,
    socketStallGraceMs,
    socketStallSweepMs,
    socketBufferedAmount,
    wsHeartbeatIntervalMs,
    wsHeartbeatMaxMissed,
  } = ctx;

  // Sockets we've already debug-logged a raw (uncomposed) broadcast for, so the
  // diagnostic below fires at most once per socket instead of once per broadcast.
  const rawBroadcastLogged = new WeakSet<import("ws").WebSocket>();

  // Per-socket terminal-stream routing + backpressure state.
  //  - mode: "legacy" until the client sends its first terminal:subscribe, then
  //    "filtered". A legacy socket (e.g. a page loaded before this rollout)
  //    keeps receiving the full terminal broadcast so it never blanks out.
  //  - sessions: subscribed ids mapped to the last sequence replayed to this
  //    socket. Older renderers can answer queries found in the history.
  //  - congested: once tripped, every send to this socket is suppressed while
  //    the 1013 close handshake drains (the "whole-socket gate").
  type SocketRouting = {
    mode: "legacy" | "filtered";
    sessions: Map<string, number>;
    congested: boolean;
    closeTimer: ReturnType<typeof setTimeout> | null;
    /**
     * Bytes of replay frames still queued on this socket. Replay is a bounded,
     * expected burst — it must not make the next live frame trip the bound, or a
     * reconnect into a grid becomes a 1013 loop. Maintained precisely: bumped
     * when a replay is enqueued and decremented by that replay's send-drain
     * callback when it flushes, so it only ever counts replay actually in the
     * queue — never already-drained replay or any live/state byte.
     */
    exemptBytes: number;
    /**
     * Client session id resolved at subscribe time, used to re-validate profile
     * access on every routed frame (a profile switch must stop old-profile
     * sessions immediately). Same identity subscribe authz used, so the two can
     * never disagree.
     */
    clientSessionId: string;
    /**
     * Latest-wins coalescer for this socket's state:updated frames. Created on
     * the first state send. Keeps at most one state frame in flight and one
     * newest pending, so a mutation burst never queues N historical snapshots.
     */
    stateCoalescer: ReturnType<typeof makeStateCoalescer> | null;
    /**
     * When the live backlog first crossed SOCKET_STALL_THRESHOLD_BYTES without
     * since draining below it, or null while healthy. Drives socketStallDecision
     * in the periodic sweep — the socket is closed only if this timestamp ages
     * past the grace window with no drain progress.
     */
    backlogSince: number | null;
    /**
     * When the live backlog FIRST crossed the watermark, and unlike backlogSince
     * NOT reset when it shrinks — so the telemetry can record total end-to-end
     * time-to-drain (first-crossing → cleared), not just the final drain step.
     * backlogSince drives the stall/close grace (must reset on progress);
     * backlogEnteredAt drives the drain-time metric (must not). Null while healthy.
     */
    backlogEnteredAt: number | null;
    /** Previous live-backlog sample, so the sweep can detect drain progress. */
    lastLiveBacklog: number;
    /** Server-minted isolation boundary for Git interests owned by this socket. */
    interestOwnerPrefix: string;
    /**
     * Detail resources this socket has declared interest in (mounted panes /
     * visible grid cells), analogous to the terminal subscription set. Only
     * known + profile-authorized keys are stored; recomputed on every
     * resource:interest message and resent by the client on reconnect.
     */
    interests: Set<string>;
    /**
     * Last revision token pushed to this socket per interested resource, so a
     * state:updated only emits a resource:invalidate when the resource actually
     * changed (no pointless refetch of an unchanged detail).
     */
    sentRevisions: Map<string, string>;
  };

  const socketRouting = new WeakMap<import("ws").WebSocket, SocketRouting>();

  // Maps each WS socket to its advertised state-protocol version (2 for a slim
  // client, 1/absent for a legacy tab that must keep receiving full payloads).
  const socketProtocol = new WeakMap<import("ws").WebSocket, number>();

  // Maps each WS socket to its negotiated capability set (see selectCapabilities).
  const socketCapabilities = new WeakMap<import("ws").WebSocket, string[]>();

  // Upper bound on resource-interest keys one message may carry — a defence
  // against a buggy/hostile client, sized well above any real visible grid.
  const MAX_INTERESTS = 128;

  // Diagnostics only — frame sizes, coalescing counts, backlog high-water and
  // drain times. Never a hard pass/fail limit (see the backpressure policy in
  // plan-remote-payload-slim.md). Logged periodically and on close.
  const telemetry = createRemoteTelemetry();

  function rebuildWorkspaceProfiles(): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appState = ((runtime.getPayload() as any)?.appState || {}) as any;
    serverState.cachedWorkspaceProfiles = new Map<string, string>(
      ((appState.workspaces as { id?: string; profileId?: string }[]) || [])
        .filter((ws) => ws?.id)
        .map((ws) => [String(ws.id), String(ws.profileId || "default")]),
    );
  }

  function routingFor(socket: import("ws").WebSocket): SocketRouting {
    let routing = socketRouting.get(socket);
    if (!routing) {
      routing = {
        mode: "legacy",
        sessions: new Map(),
        congested: false,
        closeTimer: null,
        exemptBytes: 0,
        clientSessionId: "",
        stateCoalescer: null,
        backlogSince: null,
        backlogEnteredAt: null,
        lastLiveBacklog: 0,
        interestOwnerPrefix: randomUUID(),
        interests: new Set(),
        sentRevisions: new Map(),
      };
      socketRouting.set(socket, routing);
    }
    return routing;
  }

  /**
   * Mark a socket congested and start a bounded close→terminate sequence. Once
   * congested, checkedSend suppresses ALL further sends to it, so queued memory
   * can actually drain instead of being re-grown by state/docker/ssh messages.
   */
  function markCongested(socket: import("ws").WebSocket, bufferedBytes: number, frameBytes: number): void {
    const routing = routingFor(socket);
    if (routing.congested) return;
    routing.congested = true;
    log.warn("WebSocket backpressure limit exceeded — closing client", {
      sessionRef: remoteSessionRef(socketSession.get(socket) || ""),
      bufferedBytes,
      frameBytes,
      subscriptions: routing.sessions.size,
    });
    try {
      socket.close(1013, "backpressure");
    } catch {
      // already closing/closed
    }
    routing.closeTimer = setTimeout(() => {
      serverState.congestionTerminateCount++;
      try {
        socket.terminate();
      } catch {
        // noop
      }
    }, congestionCloseGraceMs);
    routing.closeTimer.unref?.();
  }

  /**
   * Single checked send for every outbound WS message. Respects the congestion
   * gate and skips non-open sockets. A FILTERED socket is bounded on EVERY
   * non-replay send (terminal, state:updated, docker, ssh) — any of them can push
   * it into congestion, so the queue is bounded across all message types.
   * LEGACY (pre-rollout) sockets are never tripped: they have no resubscribe/
   * replay path to heal a 1013-induced gap, so unbounded-but-eventually-delivered
   * is the lesser evil (dead sockets are still reaped by the heartbeat).
   * Replay (`exempt: true`) is excluded from the bound — a bounded one-shot
   * payload per session — and its bytes are credited as exempt only while they
   * sit in the queue: the send-drain callback uncredits them the moment they
   * flush, so a later live frame is measured against the real backlog.
   */
  function checkedSend(socket: import("ws").WebSocket, data: string, opts?: { exempt?: boolean }): void {
    if (socket.readyState !== socket.OPEN) return;
    const routing = socketRouting.get(socket);
    if (routing?.congested) return;
    const bytes = Buffer.byteLength(data);
    if (routing?.mode === "filtered" && !opts?.exempt) {
      const buffered = socketBufferedAmount(socket);
      telemetry.recordFrame(bytes);
      telemetry.recordBacklog(Math.max(0, buffered - (routing.exemptBytes || 0)));
      // Memory-safety ceiling ONLY, evaluated on the existing backlog — a single
      // large frame is never treated as congestion (that was the 2.4.11 loop).
      // A genuinely stalled socket is caught by the time-based stall sweep.
      const decision = terminalBackpressureDecision(routing.exemptBytes || 0, buffered, SOCKET_HARD_CEILING_BYTES);
      if (decision.trip) {
        markCongested(socket, buffered, bytes);
        return;
      }
    }
    if (opts?.exempt && routing) {
      routing.exemptBytes += bytes;
      socket.send(data, () => {
        routing.exemptBytes = Math.max(0, routing.exemptBytes - bytes);
      });
    } else {
      socket.send(data);
    }
  }

  /**
   * Send a state:updated frame through the socket's latest-wins coalescer:
   * exactly one state frame in flight per socket, and if more state arrives
   * while it is sending, only the newest is kept and sent next. This is the
   * primary protection against a mutation burst queuing obsolete snapshots.
   * Unlike ordered streams (terminal/docker/ssh) state has no ordering to
   * preserve — only the latest revision matters.
   */
  function sendStateFrame(socket: import("ws").WebSocket, msg: string): void {
    if (socket.readyState !== socket.OPEN) return;
    const routing = routingFor(socket);
    if (routing.congested) return;
    if (!routing.stateCoalescer) {
      routing.stateCoalescer = makeStateCoalescer((data, onDrain) => {
        // The socket may have congested/closed between enqueue and this
        // dispatch; drop silently (the coalescer dies with the socket).
        if (socket.readyState !== socket.OPEN || routing.congested) return;
        const frameBytes = Buffer.byteLength(data);
        const buffered = socketBufferedAmount(socket);
        telemetry.recordFrame(frameBytes);
        telemetry.recordBacklog(Math.max(0, buffered - (routing.exemptBytes || 0)));
        if (routing.mode === "filtered") {
          const decision = terminalBackpressureDecision(routing.exemptBytes || 0, buffered, SOCKET_HARD_CEILING_BYTES);
          if (decision.trip) {
            markCongested(socket, buffered, frameBytes);
            return;
          }
        }
        socket.send(data, () => {
          telemetry.recordStateSent();
          onDrain();
        });
      });
    }
    telemetry.recordStateProduced();
    if (routing.stateCoalescer.enqueue(msg) === "coalesced") telemetry.recordStateCoalesced();
  }

  /**
   * Send ONE catch-up state:updated frame to a single socket, composed + slimmed
   * for its protocol/capabilities/session. Used by the WS open handoff (stale
   * `?rev=`) and the `state:sync` message (first-connect [bootstrap, open] gap).
   */
  async function sendCoreCatchUp(socket: import("ws").WebSocket, wsSessionId: string): Promise<void> {
    // Both call sites either fire this without awaiting (the state:sync
    // message handler) or await it from an async callback with no enclosing
    // try/catch (the connection handler) — a rejection from getInitialState()
    // (git/docker refreshes can throw) would otherwise be an unhandled
    // rejection, and the client would silently never receive its catch-up
    // core with no log tying the failure to this socket.
    try {
      const baseInitial = await runtime.getInitialState();
      if (socket.readyState !== socket.OPEN) return;
      const socketProto = socketProtocol.get(socket) || 1;
      const payload = adaptRemoteResponse(baseInitial, {
        protocol: socketProto,
        capabilities: socketCapabilities.get(socket) ?? selectCapabilities(null, socketProto),
        coreRevision: serverState.coreRevision,
        deliverCore: true, // a catch-up frame IS a core push, not a mutation ack
        sessionId: wsSessionId || "",
        registry,
        stripShareUrls: isAuxiliaryOrigin || Boolean(wsSessionId && activeSessions.get(wsSessionId)?.deviceId),
        confinedPhone: phoneSockets.has(socket),
      });
      sendStateFrame(socket, JSON.stringify({ type: "state:updated", payload }));
    } catch (err) {
      log.warn("WebSocket catch-up failed", {
        sessionRef: remoteSessionRef(wsSessionId),
        err: (err as Error)?.message || String(err),
      });
    }
  }

  function broadcast(message: unknown): void {
    const payload = JSON.stringify(message);
    for (const socket of sockets) checkedSend(socket, payload);
  }

  /**
   * Route a live terminal frame (`terminal:data` or `terminal:exit`). Legacy
   * sockets get every frame AND are never tripped by the backpressure bound — a
   * pre-rollout page has no subscribe/replay mechanism to heal a 1013-induced
   * gap, so for it the old unbounded-but-eventually-delivered behaviour is the
   * lesser evil (dead sockets are still reaped by the heartbeat). Filtered
   * sockets get only their subscribed sessions and are subject to the bound;
   * they heal via resubscribe + replay after a 1013.
   *
   * `terminal:exit` is filtered exactly like data: the runtime folds the exit
   * notice into replay for an unexpected exit (see runtime-terminal-events.ts), so a hidden pane
   * still sees "[process exited]" when it later subscribes and replays. A
   * separate broadcast would only duplicate that, and would leak exit metadata
   * (plus grow a renderer buffer) on sockets that don't render the session.
   */
  /**
   * An SSH prompt event is broadcast, except for a private session: an `ssh-file:` session owned by a remote
   * client goes to the sockets of THAT client's session only, every other private session to nobody.
   */
  function routeSshPromptEvent(type: string, payload: unknown): void {
    const sessionId = (payload as { sessionId?: unknown })?.sessionId;
    const owner = remoteSshFilePromptOwner(runtime, sessionId);
    if (owner) {
      const serialized = JSON.stringify({ type, payload });
      for (const socket of sockets) {
        const clientSessionId = socketSession.get(socket);
        if (clientSessionId && remoteViewerId(clientSessionId) === owner) checkedSend(socket, serialized);
      }
      return;
    }
    routeSshSessionEvent(type, payload);
  }

  function routeSshSessionEvent(type: string, payload: unknown): void {
    const sessionId = (payload as { sessionId?: unknown })?.sessionId;
    if (typeof sessionId !== "string" || isDesktopPrivateSshSession(runtime, sessionId)) return;
    const serialized = JSON.stringify({ type, payload });
    for (const socket of sockets) {
      if (viewerMayTouchTerminal(socketSession.get(socket) || "", sessionId)) checkedSend(socket, serialized);
    }
  }

  function routeTerminalFrame(type: "terminal:data" | "terminal:exit", payload: unknown): void {
    const sessionId = String((payload as { sessionId?: unknown })?.sessionId || "");
    if (isDesktopPrivateSshSession(runtime, sessionId)) return;
    const serialized = JSON.stringify({ type, payload });
    for (const socket of sockets) {
      const routing = socketRouting.get(socket);
      if (routing?.mode === "filtered") {
        if (!routing.sessions.has(sessionId)) continue;
        // Re-validate on every frame against the CURRENT profile binding: if the
        // client switched profile, its old sessions must stop immediately even
        // if the resubscribe is delayed, lost, or rejected. Drop the stale
        // subscription so it can't route again until a fresh subscribe re-adds it.
        const client = routing.clientSessionId ? registry.get(routing.clientSessionId) : undefined;
        if (
          runtime.isReviewAgentPreparationSessionId?.(sessionId)
            ? !viewerMayTouchReviewSetup(routing.clientSessionId || "", sessionId)
            : !canAccessTerminalSession(client, serverState.cachedWorkspaceProfiles, sessionId)
        ) {
          routing.sessions.delete(sessionId);
          continue;
        }
        checkedSend(socket, serialized);
      } else if (!runtime.isReviewAgentPreparationSessionId?.(sessionId)) {
        // A phone is held to its profile here too; every other legacy viewer keeps the full broadcast.
        if (phoneSockets.has(socket)) {
          const client = registry.get(socketSession.get(socket) || "");
          if (!client || !canAccessTerminalSession(client, serverState.cachedWorkspaceProfiles, sessionId)) continue;
        }
        checkedSend(socket, serialized);
      }
    }
  }

  /**
   * Whether a WS client may stream a terminal session, given a workspace→
   * profile map computed ONCE per subscribe request (runtime.getPayload() is a
   * deep state clone — never call it per session id). Mirrors the profile/
   * workspace binding used by per-client state composition: a composed client
   * may only reach sessions whose workspace is in its active profile; an
   * uncomposed/token socket sees the raw (unfiltered) state and so may reach
   * any session.
   */
  function canAccessTerminalSession(
    client: { profileId: string } | undefined,
    workspaceProfiles: Map<string, string>,
    terminalSessionId: string,
  ): boolean {
    const workspaceId = terminalSessionId.split(":")[0];
    if (!workspaceId) return false;
    const profileId = workspaceProfiles.get(workspaceId);
    if (profileId === undefined) return false;
    if (!client) return true; // uncomposed socket sees raw state → all workspaces
    return profileId === client.profileId;
  }

  /**
   * Whether a WS client may WRITE to a terminal session: the same profile binding
   * a subscribe is held to, applied to keystrokes and resizes. A socket that is
   * bound (cookie session, or a token client that sent a client id) may only reach
   * sessions of its own profile; an unbound socket (master token, no client id, so
   * no registry record) keeps reaching every session, exactly as it does for reads.
   * Reading the session from the registry per message is a map lookup — the
   * workspace→profile map is the cached one, never a getPayload() per keystroke.
   */
  function viewerMayTouchTerminal(clientSessionId: string, terminalSessionId: string): boolean {
    const client = clientSessionId ? registry.get(clientSessionId) : undefined;
    return canAccessTerminalSession(client, serverState.cachedWorkspaceProfiles, terminalSessionId);
  }

  function viewerMayTouchReviewSetup(clientSessionId: string, terminalSessionId: string): boolean {
    if (!runtime.isReviewAgentPreparationSessionId?.(terminalSessionId)) return false;
    const client = clientSessionId ? registry.get(clientSessionId) : undefined;
    if (!client) return false;
    return (
      runtime.reviewAgentPreparationSessionOwner?.(terminalSessionId) === remoteViewerId(clientSessionId) &&
      runtime.reviewAgentPreparationSessionProfile?.(terminalSessionId) === client.profileId
    );
  }

  /**
   * Handle a terminal:subscribe. The client sends its COMPLETE desired set.
   *
   * Ordering invariant (see plan v2): after validation there is NO `await`
   * between snapshotting a session's replay and adding it to the live set, so a
   * live frame emitted synchronously right after can never slip in ahead of the
   * replay or fall into a gap. Validation/authz happens BEFORE that section.
   */
  function handleTerminalSubscribe(
    socket: import("ws").WebSocket,
    clientSessionId: string,
    requestedRaw: string[],
    replayRaw: string[] = [],
    haveRaw?: { sessionId: string; epoch: string; seq: number }[],
  ): void {
    // A well-formed subscribe means a capable client → filtered mode, even if
    // the request is ultimately rejected, so it never falls back to broadcast.
    const routing = routingFor(socket);
    routing.mode = "filtered";
    // Remember the resolved client identity so routeTerminalFrame can re-validate
    // profile access per frame with the SAME identity used for subscribe authz.
    routing.clientSessionId = clientSessionId;

    const requested = Array.from(new Set(requestedRaw));
    // Over the cap → reject the WHOLE request rather than silently subscribing to
    // a truncated 64-id subset (a partial set is exactly what the plan forbids).
    // The cap sits well above any real visible grid, so this only fires for a
    // buggy/hostile client.
    if (requested.length > MAX_SUBSCRIBED_SESSIONS) {
      log.warn("WebSocket terminal subscribe rejected: over id cap", {
        sessionRef: remoteSessionRef(clientSessionId),
        requested: requested.length,
        cap: MAX_SUBSCRIBED_SESSIONS,
      });
      return;
    }

    // One payload snapshot per request (deep clone — see canAccessTerminalSession).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appState = ((runtime.getPayload() as any)?.appState || {}) as any;
    const workspaceProfiles = new Map<string, string>(
      ((appState.workspaces as { id?: string; profileId?: string }[]) || [])
        .filter((ws) => ws?.id)
        .map((ws) => [String(ws.id), String(ws.profileId || "default")]),
    );
    // Set of session ids that map to a currently-existing panel. A removed
    // panel's session id must be rejected so a client can't re-request (and be
    // re-served) the stale replay of a pane that no longer exists.
    const validSessionIds = new Set<string>();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const ws of (appState.workspaces as any[]) || []) {
      if (!ws?.id) continue;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const panel of (ws.panels as any[]) || []) {
        if (panel?.id) validSessionIds.add(`${ws.id}:${panel.id}`);
      }
    }
    const client = clientSessionId ? registry.get(clientSessionId) : undefined;

    // Refuse each id that is inaccessible OR names a non-existent panel, and
    // accept the rest. Refusing the whole request used to let ONE stale id — a
    // panel removed while the client's set was in flight — leave every visible
    // terminal of that client unstreamed and unreplayed. Per-id refusal keeps
    // the profile confinement exactly as strict: a refused id never enters the
    // live set, so no replay and no frame of it ever reaches this socket.
    const accepted: string[] = [];
    let unknown = 0;
    let outsideProfile = 0;
    for (const id of requested) {
      if (runtime.isReviewAgentPreparationSessionId?.(id)) {
        if (viewerMayTouchReviewSetup(clientSessionId, id)) accepted.push(id);
        else outsideProfile += 1;
      } else if (!validSessionIds.has(id)) unknown += 1;
      else if (!canAccessTerminalSession(client, workspaceProfiles, id)) outsideProfile += 1;
      else accepted.push(id);
    }
    if (unknown || outsideProfile) {
      log.warn("WebSocket terminal subscribe: refused inaccessible or unknown sessions", {
        sessionRef: remoteSessionRef(clientSessionId),
        accepted: accepted.length,
        unknown,
        outsideProfile,
      });
    }
    // An explicit replay request re-sends the snapshot of an id this socket
    // already streams: the client lost its proof of having rendered it (it was
    // told the connection dropped) while the socket itself stayed up, and an
    // already-subscribed id is otherwise never replayed again.
    const replayRequested = new Set(replayRaw);

    // Only a client that sent `have` can append a delta. A forced replay ignores its claim.
    const claims = haveRaw && new Map(haveRaw.map((claim) => [claim.sessionId, claim]));

    // --- critical section: no await between snapshot and set-add ---
    const nextSessions: SocketRouting["sessions"] = new Map();
    for (const id of accepted) {
      const current = routing.sessions.get(id);
      if (current !== undefined && !replayRequested.has(id)) {
        nextSessions.set(id, current);
        continue;
      }
      const snapshot: TerminalReplayUpdate = claims
        ? runtime.getTerminalReplayUpdate(id, replayRequested.has(id) ? undefined : claims.get(id))
        : runtime.getTerminalReplaySnapshot(id);
      nextSessions.set(id, snapshot.throughSeq);
      checkedSend(
        socket,
        JSON.stringify({
          type: "terminal:replay",
          payload: {
            sessionId: id,
            data: snapshot.data,
            throughSeq: snapshot.throughSeq,
            ...(snapshot.epoch ? { epoch: snapshot.epoch } : {}),
            ...(snapshot.delta ? { delta: true, fromSeq: snapshot.fromSeq } : {}),
          },
        }),
        // Replay bytes are excluded from the backpressure bound the next live
        // frame is checked against — see SocketRouting.exemptBytes.
        { exempt: true },
      );
      const connection = runtime.getSshConnectionState?.(id);
      if (connection) checkedSend(socket, JSON.stringify({ type: "ssh:connection-state", payload: connection }));
    }
    routing.sessions = nextSessions;
  }

  /**
   * Handle a resource:interest message. The client sends its COMPLETE set of
   * mounted/visible detail-resource keys (git panes, docker pane, inbox/review
   * panes across every visible grid cell). We keep only the keys that are known
   * AND authorized for the client's profile, then push an immediate
   * resource:invalidate for each NEWLY-interested key so the client fetches it.
   * Ongoing changes are pushed from the state:updated loop. Dropped resources
   * stop receiving invalidations. Mirrors terminal:subscribe (idempotent,
   * client resends on reconnect).
   */
  function handleResourceInterest(
    socket: import("ws").WebSocket,
    clientSessionId: string,
    requestedRaw: string[],
  ): void {
    const routing = routingFor(socket);
    const previousInterests = routing.interests;
    const requested = Array.from(new Set(requestedRaw));
    if (requested.length > MAX_INTERESTS) {
      log.warn("WebSocket resource interest rejected: over cap", {
        sessionRef: remoteSessionRef(clientSessionId),
        requested: requested.length,
        cap: MAX_INTERESTS,
      });
      return;
    }
    const raw = runtime.getPayload() as Record<string, unknown>;
    const profileId = clientSessionId ? (registry.get(clientSessionId)?.profileId ?? null) : null;
    const next = new Set<string>();
    for (const key of requested) {
      if (!isKnownResourceKey(key)) continue;
      if (!resourceProfileAuthorized(raw, profileId, key)) continue;
      next.add(key);
    }
    // Forget revisions for resources no longer of interest.
    for (const key of [...routing.sentRevisions.keys()]) {
      if (!next.has(key)) routing.sentRevisions.delete(key);
    }
    // For newly-interested resources, prime the revision and push an immediate
    // invalidate so the client fetches the current detail once.
    for (const key of next) {
      if (routing.interests.has(key)) continue;
      const rev = resourceRevision(raw, key);
      routing.sentRevisions.set(key, rev);
      checkedSend(socket, JSON.stringify({ type: "resource:invalidate", payload: { resource: key, revision: rev } }));
      if (key.startsWith("git:")) {
        runtime.setGitInterest?.(
          `remote-ws:${routing.interestOwnerPrefix}:resource:${key}`,
          key.slice("git:".length),
          "",
          "detail",
          true,
          clientSessionId ? remoteViewerId(clientSessionId) : undefined,
        );
      }
    }
    routing.interests = next;
    const priorGit = Array.from(previousInterests).filter((key) => key.startsWith("git:"));
    const activeGit = new Set(Array.from(next).filter((key) => key.startsWith("git:")));
    for (const key of priorGit) {
      if (!activeGit.has(key)) {
        const workspaceId = key.slice("git:".length);
        runtime.setGitInterest?.(
          `remote-ws:${routing.interestOwnerPrefix}:resource:${key}`,
          workspaceId,
          "",
          "detail",
          false,
          clientSessionId ? remoteViewerId(clientSessionId) : undefined,
        );
      }
    }
  }

  function handleGitInterest(
    socket: import("ws").WebSocket,
    clientSessionId: string,
    interest: ReturnType<typeof wsGitInterestSchema.parse>,
  ): void {
    const routing = routingFor(socket);
    const raw = runtime.getPayload() as Record<string, unknown>;
    const profileId = clientSessionId ? (registry.get(clientSessionId)?.profileId ?? null) : null;
    if (interest.active && !resourceProfileAuthorized(raw, profileId, `git:${interest.workspaceId}`)) {
      log.warn("WebSocket Git interest rejected: workspace outside caller profile", {
        sessionRef: remoteSessionRef(clientSessionId),
      });
      return;
    }
    const ownerId = `remote-ws:${routing.interestOwnerPrefix}:view:${interest.viewId}`;
    try {
      runtime.setGitInterest?.(
        ownerId,
        interest.workspaceId,
        interest.rootPath,
        interest.scope,
        interest.active,
        clientSessionId ? remoteViewerId(clientSessionId) : undefined,
        interest.generation,
      );
    } catch (error) {
      log.warn("WebSocket Git interest rejected", {
        sessionRef: remoteSessionRef(clientSessionId),
        error: (error as Error)?.message || String(error),
      });
    }
  }

  /**
   * After a state change, tell each socket which of its interested resources
   * actually changed (revision differs from the last one we sent it). The client
   * refetches only those — hidden resources get nothing, unchanged resources get
   * nothing. `rawPayload` is the full (unslimmed) payload so revisions read the
   * real git/provider/docker fields.
   */
  function pushResourceInvalidations(socket: import("ws").WebSocket, rawPayload: Record<string, unknown>): void {
    const routing = socketRouting.get(socket);
    if (!routing || routing.interests.size === 0) return;
    for (const key of routing.interests) {
      const rev = resourceRevision(rawPayload, key);
      if (routing.sentRevisions.get(key) === rev) continue;
      routing.sentRevisions.set(key, rev);
      checkedSend(socket, JSON.stringify({ type: "resource:invalidate", payload: { resource: key, revision: rev } }));
    }
  }

  function handleWebSocketUpgradeRequest(
    request: IncomingMessage,
    socket: import("node:stream").Duplex,
    head: Buffer,
  ): void {
    if (isLoopbackOrigin && !relayGuardPassed(request.headers)) {
      audit.warn("relay origin request rejected", {
        surface: "websocket",
        routeCategory: "pre-routing",
        statusCode: 403,
        reason: "loopback-guard",
      });
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url || "/", "http://localhost");
    } catch (err) {
      log.error("WebSocket upgrade rejected: malformed request target", {
        errorName: err instanceof Error ? err.name : "Error",
        errorCode: typeof err === "object" && err !== null && "code" in err ? String(err.code) : undefined,
        remoteAddress: request.socket?.remoteAddress,
      });
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n", () => socket.destroy());
      return;
    }
    // WS upgrade accepts either the master token (Bearer header or
    // ?token= URL — useful for non-browser clients that don't carry
    // cookies) or the session cookie set during bootstrap. Browsers
    // attach cookies to WS upgrade requests automatically, so the
    // renderer's `new WebSocket(url)` call no longer needs the token
    // in the URL once the user has bootstrapped.
    if (url.pathname !== "/ws" || !isAuthorized(request.url || "/", request.headers)) {
      const rejectedCookie = getSessionFromRequest(request.headers);
      const temporarilyPaused = url.pathname === "/ws" && isTemporarilyPausedSession(rejectedCookie);
      const blocked = url.pathname === "/ws" && !temporarilyPaused ? failedAuthentication(request, "ws") : false;
      log.warn("WebSocket upgrade rejected: unauthorized", {
        path: loggedPath(url.pathname),
        remoteAddress: request.socket?.remoteAddress,
        ...(temporarilyPaused ? { reason: "temporarily-paused" } : {}),
      });
      socket.write(
        `HTTP/1.1 ${blocked ? "429 Too Many Requests" : temporarilyPaused ? "423 Locked" : "401 Unauthorized"}\r\n${
          temporarilyPaused
            ? `Set-Cookie: ${SESSION_COOKIE_NAME}=; ${buildSessionCookieAttrs(request.headers, 0)}\r\n`
            : ""
        }\r\n`,
      );
      socket.destroy();
      return;
    }
    // CSRF guard for the WebSocket: a malicious page in the user's browser
    // could open ws://host:port/ws?token=<leaked> and (since browsers send
    // cookies/auth headers cross-origin for WS) ride the user's session.
    // Refuse upgrades whose Origin doesn't match the Host the user is
    // connecting to. Same-origin and tooling without an Origin header (curl,
    // websocat, the Electron renderer) still pass.
    const origin = (request.headers.origin || "").toString();
    if (origin) {
      try {
        const originUrl = new URL(origin);
        const host = (request.headers.host || "").toString().toLowerCase();
        const expected =
          `${originUrl.hostname}:${originUrl.port || (originUrl.protocol === "https:" ? "443" : "80")}`.toLowerCase();
        if (host && host !== expected && host !== originUrl.hostname.toLowerCase()) {
          log.warn("WebSocket upgrade rejected: origin/host mismatch", { origin, host });
          socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          socket.destroy();
          return;
        }
      } catch {
        log.warn("WebSocket upgrade rejected: malformed Origin", { origin });
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      void handleWsUpgrade(request, ws);
    });
  }

  // wss.handleUpgrade's callback type is (ws) => void — same reasoning as
  // handleHttpRequest above: an async listener passed directly is a
  // floating promise from Node's perspective. Named + wrapped in try/catch
  // so a synchronous throw anywhere in the (long) connection-setup body
  // can't become an unhandled rejection that silently drops the socket.
  async function handleWsUpgrade(request: IncomingMessage, ws: import("ws").WebSocket): Promise<void> {
    try {
      sockets.add(ws);
      // Start in legacy mode: the socket receives the full terminal broadcast
      // until it sends its first terminal:subscribe (see handleTerminalSubscribe).
      // Use the physical socket for replies only. Authorization, visibility
      // and user actions continue to use the logical session identity.
      const replyRouting = routingFor(ws);
      const replySource = `remote-ws:${replyRouting.interestOwnerPrefix}`;
      const receivesTerminal = (id: string, seq?: number) => {
        if (replyRouting.mode === "legacy") return true;
        const replayThrough = replyRouting.sessions.get(id);
        return replayThrough !== undefined && (seq === undefined || seq > replayThrough);
      };
      // Record the state-protocol the client advertised (?sp=2). Absent → 1
      // (legacy tab): it keeps receiving the full composed payload and never
      // gets slimmed, so an old open page never silently consumes the v2 shape.
      // A mobile session is always v2 with the full capability set — see the HTTP
      // equivalent (apiIsMobile) for why a client-chosen protocol 1 must not apply.
      const wsSessionId = sessionIdForRequest(request.url || "/", request.headers);
      if (wsSessionId) {
        socketIdentitySession.set(ws, wsSessionId);
        const unregister = runtime.registerTerminalReplySource?.(remoteViewerId(wsSessionId), receivesTerminal);
        if (unregister) ws.once("close", unregister);
      }
      const wsIsMobile = Boolean(wsSessionId && activeSessions.get(wsSessionId)?.deviceId);
      if (wsIsMobile) phoneSockets.add(ws);
      const wsForcesCore = wsIsMobile || isPeerOrigin;
      const wsAdvertisedProtocol = wsForcesCore
        ? REMOTE_STATE_PROTOCOL
        : requestProtocol(request.url || "/", request.headers);
      socketProtocol.set(ws, wsAdvertisedProtocol);
      // Negotiate + record capabilities (?caps=). The intersection with what the
      // server supports selects the response contract and is echoed to the client.
      const wsCapabilities = selectCapabilities(
        wsForcesCore ? [] : requestCapabilities(request.url || "/", request.headers),
        wsAdvertisedProtocol,
      );
      socketCapabilities.set(ws, wsCapabilities);
      // Tolerant heartbeat: count consecutive missed pongs instead of the
      // binary alive/dead flag. A pong on any tick resets the counter.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- missedPongs is the heartbeat counter attached to the ws instance
      (ws as any).missedPongs = 0;
      ws.on("pong", () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (ws as any).missedPongs = 0;
      });
      // Tag the socket with its session so per-client state can be composed on broadcast.
      const wsComposed = Boolean(wsSessionId && activeSessions.has(wsSessionId));
      if (wsComposed) {
        socketSession.set(ws, wsSessionId);
        registry.bumpLastSeen(wsSessionId);
        if (activeSessions.get(wsSessionId)?.deviceId) publishMobileSessions();
      }
      // Diagnostic for the mobile workspace flip-flop: `composed=false` means this
      // socket will get RAW broadcasts (no remoteClient) and the renderer will fall
      // back; `hadCookie` with a token-client sessionRef means the cookie session was
      // present but stale (e.g. after a server restart), so HTTP and WS can resolve to
      // different identities. sessionRef encodes cookie-vs-token-client + a digest.
      log.debug("WebSocket session resolution", {
        sessionRef: remoteSessionRef(wsSessionId),
        composed: wsComposed,
        hadCookie: Boolean(getSessionFromRequest(request.headers)),
      });
      log.info("WebSocket client connected", {
        remoteAddress: request.socket?.remoteAddress,
        sessionRef: remoteSessionRef(wsSessionId),
        total: sockets.size,
      });
      let timingLogged = false;
      // Opt-ins of a page that can take delta replays (see `buildWsParams` in src/transport.ts).
      const wsQuery = new URL(request.url || "/", "http://localhost").searchParams;
      // `trd`: this page re-sends its subscription as soon as the socket opens. Broadcasting live frames
      // to it before that would leave a hole in front of the delta it is about to ask for.
      if (wsQuery.get("trd") === "1") {
        replyRouting.mode = "filtered";
        replyRouting.clientSessionId = wsSessionId;
      }
      // `trp`: a fresh document wants its selected terminal without waiting for its own subscribe. It
      // takes the subscribe path itself, so authorization, routing and backpressure are identical.
      const selectedSessionId = wsQuery.get("trp") === "1" ? registry.get(wsSessionId)?.activeSessionId : "";
      if (selectedSessionId) {
        try {
          handleTerminalSubscribe(ws, wsSessionId, [selectedSessionId], [], []);
        } catch (err) {
          log.warn("WebSocket early terminal replay failed", {
            sessionRef: remoteSessionRef(wsSessionId),
            errorName: err instanceof Error ? err.name : "Error",
          });
        }
      }
      // NOTE: every ws.on(...) handler is registered BEFORE the awaited
      // initial-state send below. getInitialState() can take hundreds of ms
      // (git/docker refreshes); a reconnecting client sends terminal:subscribe
      // immediately in its open handler, and `ws` emits "message" with no
      // listener during that await — the subscribe would be silently dropped
      // and the socket stuck in legacy mode with no replay.
      ws.on("message", (raw: Buffer) => {
        if (serverState.closing) return;
        // Every incoming message counts as activity — bump TTL.
        if (wsSessionId) registry.bumpLastSeen(wsSessionId);
        try {
          const message = JSON.parse(raw.toString()) as { type: string };
          // THE IDLE DEADLINE MOVES FOR MEANINGFUL TRAFFIC ONLY (production hardening §5 "Session" 7).
          // Typing, resizing, subscribing and asking for state are the user doing something; a
          // `state:sync` catch-up or a protocol keep-alive is the client saying its socket is open,
          // and a session that could be held open forever by a keep-alive has no idle deadline at
          // all. The absolute deadline is never moved by either — and a session already past a
          // deadline is closed HERE rather than at the next HTTP request, which for an open terminal
          // socket may be hours away.
          const meaningful =
            message.type === "terminal:input" ||
            message.type === "terminal:submit" ||
            message.type === "terminal:resize" ||
            message.type === "terminal:subscribe" ||
            message.type === "docker:shell:write" ||
            message.type === "docker:shell:resize" ||
            message.type === "resource:interest" ||
            message.type === "git:interest" ||
            // The mobile page's foreground heartbeat: sent only while the page is visible, not
            // suspended and holding an open socket, i.e. while somebody is watching. Unlike a bare
            // keep-alive it is gated on that presence on the client, and the absolute deadline still
            // bounds it. Without it a phone watching output was logged out after the idle window.
            (message.type === "client:presence" && Boolean(activeSessions.get(wsSessionId)?.deviceId));
          if (wsSessionId && !touchMobileSession(wsSessionId, meaningful)) {
            try {
              ws.close(1008, "session expired");
            } catch {
              // Already closing.
            }
            return;
          }
          if (message.type === "client:presence" && wsSessionId && activeSessions.get(wsSessionId)?.deviceId) {
            const record = activeSessions.get(wsSessionId);
            if (record) {
              record.lastForegroundAt = Date.now();
              publishMobileSessions();
            }
          }
          if (message.type === "terminal:input") {
            const parsed = wsTerminalInputSchema.safeParse(message);
            if (parsed.success && isDesktopPrivateSshSession(runtime, parsed.data.sessionId)) {
              log.warn("WebSocket terminal input rejected: desktop SSH test sessions are private", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            } else if (
              parsed.success &&
              (runtime.isReviewAgentPreparationSessionId?.(parsed.data.sessionId)
                ? !viewerMayTouchReviewSetup(wsSessionId, parsed.data.sessionId)
                : !viewerMayTouchTerminal(wsSessionId, parsed.data.sessionId))
            ) {
              log.warn("WebSocket terminal input rejected: session outside caller profile", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            } else if (parsed.success) {
              const reply = isTerminalReply(parsed.data.data);
              if (reply && !receivesTerminal(parsed.data.sessionId)) return;
              log.debug("WebSocket terminal input", {
                sessionRef: remoteSessionRef(wsSessionId),
                terminalSessionId: parsed.data.sessionId,
                bytes: Buffer.byteLength(parsed.data.data || "", "utf8"),
              });
              // A mobile session's typing is audited as counts only (never the bytes). Nothing is
              // recorded for a master-token or browser session — it has no device id.
              if (wsSessionId) recordMobileTerminalInput(wsSessionId, parsed.data.sessionId, parsed.data.data || "");
              const viewerId = wsSessionId ? remoteViewerId(wsSessionId) : undefined;
              if (runtime.isReviewAgentPreparationSessionId?.(parsed.data.sessionId))
                runtime.reviewAgentPreparationWrite(parsed.data.sessionId, parsed.data.data, viewerId || "");
              else
                runtime.writeToSession(
                  parsed.data.sessionId,
                  parsed.data.data,
                  viewerId,
                  parsed.data.originWorkspaceId,
                  parsed.data.pointerArrival,
                  reply
                    ? {
                        source: replySource,
                        seq: parsed.data.replyToSeq,
                        replayThrough: replyRouting.sessions.get(parsed.data.sessionId),
                      }
                    : undefined,
                );
            } else {
              log.warn("WebSocket terminal input rejected: invalid payload", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            }
          } else if (message.type === "terminal:submit") {
            const parsed = wsTerminalSubmitSchema.safeParse(message);
            if (parsed.success && isDesktopPrivateSshSession(runtime, parsed.data.sessionId)) {
              log.warn("WebSocket terminal submit rejected: desktop SSH test sessions are private", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            } else if (
              parsed.success &&
              (runtime.isReviewAgentPreparationSessionId?.(parsed.data.sessionId)
                ? !viewerMayTouchReviewSetup(wsSessionId, parsed.data.sessionId)
                : !viewerMayTouchTerminal(wsSessionId, parsed.data.sessionId))
            ) {
              log.warn("WebSocket terminal submit rejected: session outside caller profile", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            } else if (parsed.success) {
              const input = `${parsed.data.text}\r`;
              if (wsSessionId) recordMobileTerminalInput(wsSessionId, parsed.data.sessionId, input);
              const viewerId = wsSessionId ? remoteViewerId(wsSessionId) : undefined;
              if (runtime.isReviewAgentPreparationSessionId?.(parsed.data.sessionId))
                runtime.reviewAgentPreparationSubmit(parsed.data.sessionId, parsed.data.text, viewerId || "");
              else
                runtime.submitToSession(
                  parsed.data.sessionId,
                  parsed.data.text,
                  viewerId,
                  parsed.data.originWorkspaceId,
                );
            } else {
              log.warn("WebSocket terminal submit rejected: invalid payload", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            }
          } else if (message.type === "terminal:resize") {
            const parsed = wsTerminalResizeSchema.safeParse(message);
            if (parsed.success && isDesktopPrivateSshSession(runtime, parsed.data.sessionId)) {
              log.warn("WebSocket terminal resize rejected: desktop SSH test sessions are private", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            } else if (
              parsed.success &&
              (runtime.isReviewAgentPreparationSessionId?.(parsed.data.sessionId)
                ? !viewerMayTouchReviewSetup(wsSessionId, parsed.data.sessionId)
                : !viewerMayTouchTerminal(wsSessionId, parsed.data.sessionId))
            ) {
              log.warn("WebSocket terminal resize rejected: session outside caller profile", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            } else if (parsed.success) {
              log.debug("WebSocket terminal resize", {
                sessionRef: remoteSessionRef(wsSessionId),
                terminalSessionId: parsed.data.sessionId,
                cols: parsed.data.cols,
                rows: parsed.data.rows,
              });
              if (runtime.isReviewAgentPreparationSessionId?.(parsed.data.sessionId))
                runtime.reviewAgentPreparationResize(
                  parsed.data.sessionId,
                  parsed.data.cols,
                  parsed.data.rows,
                  remoteViewerId(wsSessionId),
                );
              else
                runtime.resizeSession(
                  parsed.data.sessionId,
                  {
                    cols: parsed.data.cols,
                    rows: parsed.data.rows,
                    cell: parsed.data.cell,
                  },
                  wsSessionId ? remoteViewerId(wsSessionId) : undefined,
                );
            } else {
              log.warn("WebSocket terminal resize rejected: invalid payload", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            }
          } else if (message.type === "docker:shell:write") {
            const parsed = wsDockerShellWriteSchema.safeParse(message);
            if (parsed.success && wsIsMobile) {
              // A docker shell is not bound to a workspace, so there is no profile to
              // compare — and it is a shell on the host. Refused for a mobile session.
              log.warn("WebSocket docker shell write rejected: mobile session", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            } else if (parsed.success) {
              runtime.dockerShellWrite(parsed.data.sessionId, parsed.data.data);
            } else {
              log.warn("WebSocket docker shell write rejected: invalid payload", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            }
          } else if (message.type === "docker:shell:resize") {
            const parsed = wsDockerShellResizeSchema.safeParse(message);
            if (parsed.success && wsIsMobile) {
              log.warn("WebSocket docker shell resize rejected: mobile session", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            } else if (parsed.success) {
              runtime.dockerShellResize(parsed.data.sessionId, parsed.data.cols, parsed.data.rows);
            } else {
              log.warn("WebSocket docker shell resize rejected: invalid payload", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            }
          } else if (message.type === "terminal:subscribe") {
            const parsed = wsTerminalSubscribeSchema.safeParse(message);
            if (parsed.success) {
              log.debug("WebSocket terminal subscribe", {
                sessionRef: remoteSessionRef(wsSessionId),
                count: parsed.data.sessionIds.length,
                ...(parsed.data.replay?.length ? { replay: parsed.data.replay.length } : {}),
              });
              handleTerminalSubscribe(ws, wsSessionId, parsed.data.sessionIds, parsed.data.replay, parsed.data.have);
            } else {
              log.warn("WebSocket terminal subscribe rejected: invalid payload", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            }
          } else if (message.type === "client:terminal-timing") {
            const parsed = wsClientTerminalTimingSchema.safeParse(message);
            // Once per socket, so a client cannot use it to fill the log.
            if (parsed.success && !timingLogged) {
              timingLogged = true;
              log.info("Remote terminal timing", { sessionRef: remoteSessionRef(wsSessionId), ...parsed.data });
            }
          } else if (message.type === "resource:interest") {
            const parsed = wsResourceInterestSchema.safeParse(message);
            if (parsed.success) {
              log.debug("WebSocket resource interest", {
                sessionRef: remoteSessionRef(wsSessionId),
                count: parsed.data.resources.length,
              });
              handleResourceInterest(ws, wsSessionId, parsed.data.resources);
            } else {
              log.warn("WebSocket resource interest rejected: invalid payload", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            }
          } else if (message.type === "git:interest") {
            const parsed = wsGitInterestSchema.safeParse(message);
            if (parsed.success) {
              handleGitInterest(ws, wsSessionId, parsed.data);
            } else {
              log.warn("WebSocket Git interest rejected: invalid payload", {
                sessionRef: remoteSessionRef(wsSessionId),
              });
            }
          } else if (message.type === "state:sync") {
            // First-connect bootstrap handoff: the very first WS URL is built
            // before the HTTP bootstrap records a revision, so it cannot carry
            // `?rev=`. The client sends its bootstrap revision here once it has
            // one; if state moved in the [bootstrap, open] window we send ONE
            // catch-up core so no update is missed. Reconnects carry `?rev=` in
            // the URL and are handled by the open handoff instead.
            const rev = Number((message as { rev?: unknown }).rev);
            if (servesRemoteCore(wsCapabilities) && Number.isFinite(rev) && rev < serverState.coreRevision) {
              log.debug("WebSocket state:sync catch-up", { sessionRef: remoteSessionRef(wsSessionId), rev });
              void sendCoreCatchUp(ws, wsSessionId);
            }
          }
        } catch (err) {
          log.warn("WebSocket message ignored: malformed JSON", {
            sessionRef: remoteSessionRef(wsSessionId),
            err: (err as Error)?.message || String(err),
          });
        }
      });

      ws.on("error", (err) => {
        log.warn("WebSocket client error", {
          sessionRef: remoteSessionRef(wsSessionId),
          err: (err as Error)?.message || String(err),
        });
      });

      ws.on("close", (code, reason) => {
        sockets.delete(ws);
        // Release routing + congestion state (and any pending terminate timer)
        // so a closed socket doesn't leak its subscription set or a live timer.
        const routing = socketRouting.get(ws);
        if (routing?.closeTimer) clearTimeout(routing.closeTimer);
        if (routing) runtime.clearGitInterestOwners?.(`remote-ws:${routing.interestOwnerPrefix}:`);
        socketRouting.delete(ws);
        if (wsSessionId && activeSessions.get(wsSessionId)?.deviceId) publishMobileSessions();
        // If this was the LAST live socket for the session, the viewer is gone
        // — drop its visible-session contribution so its panels stop counting
        // as visible, and its terminal focus. A session can hold more than one socket (reconnect race,
        // a second tab), so only drop when none remain; otherwise a transient
        // reconnect would wrongly clear a still-watching viewer.
        if (wsSessionId) {
          let stillConnected = false;
          for (const other of sockets) {
            if (socketIdentitySession.get(other) === wsSessionId) {
              stillConnected = true;
              break;
            }
          }
          if (!stillConnected) {
            cancelFileSearch("remote:" + remoteViewerId(wsSessionId));
            runtime.clearGitInterestOwners?.(`remote:${wsSessionId}:`);
            void runtime.reviewAgentPreparationStopOwner?.(remoteViewerId(wsSessionId));
            runtime.dropViewerVisibility?.(remoteViewerId(wsSessionId));
          }
        }
        const meta = {
          sessionRef: remoteSessionRef(wsSessionId),
          code,
          reason: reason?.toString("utf8") || "",
          remaining: sockets.size,
        };
        if (code === 1000 || code === 1001) {
          log.info("WebSocket client disconnected", meta);
        } else {
          log.warn("WebSocket client disconnected unexpectedly", meta);
        }
      });

      // Bootstrap→WS handoff (plan §11). A slim (remote-core-v2) client
      // bootstraps its state over HTTP `GET /api/state` (cacheable, compressible)
      // and passes the revision it received back on the WS as `?rev=`:
      //   - rev absent  → first connect, still bootstrapping over HTTP → send
      //     nothing HERE (bootstrap-once: no redundant second full transfer). The
      //     client instead sends a `state:sync` message carrying its bootstrap
      //     revision once it has one, which catches it up on any change in the
      //     [bootstrap, WS-open] window (see the message handler) — closing the
      //     race where the first socket's URL was frozen before the revision
      //     existed;
      //   - rev present and DIFFERENT from the current coreRevision → resync with
      //     ONE catch-up core. This is the single authoritative reconnect path
      //     (the client no longer also re-fetches `/api/state`). It covers two
      //     cases: (a) rev < coreRevision — a change slipped in between bootstrap
      //     and this connect, or during a reconnect gap; (b) rev > coreRevision —
      //     the server RESTARTED and its monotonic coreRevision reset below the
      //     value this client still holds, so a `<` test would wrongly send
      //     nothing and strand the client on state from the dead process. Either
      //     way the client's revision gate drops the frame if it is not newer, and
      //     after a restart the fresh core always parses as authoritative;
      //   - rev present and equal → send nothing (a no-change reconnect transfers
      //     zero state bytes).
      // A legacy socket has no HTTP bootstrap guarantee in its old renderer, so it
      // always gets the initial composed payload. Registered LAST (see the NOTE
      // above the message handler) so the await never opens a window with no
      // message listener.
      const wsServesCore = servesRemoteCore(wsCapabilities);
      const wsBootstrapRev = requestBootstrapRevision(request.url || "/");
      const needsCatchUp = wsServesCore ? wsBootstrapRev !== null && wsBootstrapRev !== serverState.coreRevision : true;
      if (needsCatchUp) await sendCoreCatchUp(ws, wsSessionId);
    } catch (err) {
      log.error("unhandled WebSocket upgrade error", { err: (err as Error)?.message || String(err) });
      try {
        ws.close(1011, "internal error");
      } catch {
        // socket may already be gone
      }
    }
  }

  function subscribeRuntime() {
    const unsubscribe = [
      // state:updated — compose per-client (and slim to the v2 core for protocol-2
      // sockets) so each browser sees only its own profile context and no heavy
      // detail. Then push targeted resource invalidations for interested details.
      runtime.on("state:updated", (payload: unknown) => {
        // Keep the per-frame authz cache fresh: a profile switch broadcasts state,
        // so routeTerminalFrame's re-check sees the new workspace→profile binding.
        rebuildWorkspaceProfiles();
        const rawPayload = payload as Record<string, unknown>;
        // One revision per broadcast — every socket's core this frame carries the
        // same coreRevision, and the next broadcast is strictly newer.
        serverState.coreRevision += 1;
        for (const socket of sockets) {
          if (socket.readyState !== socket.OPEN) continue;
          const sessionId = socketSession.get(socket);
          if (!sessionId && !rawBroadcastLogged.has(socket)) {
            // No session bound to this socket → it receives the RAW (uncomposed)
            // payload, which forces the renderer's workspace fallback. Log once so a
            // repro shows whether the affected socket ever lost its session binding.
            rawBroadcastLogged.add(socket);
            log.debug("state:updated sent without per-client composition (socket has no session)", {
              openSockets: sockets.size,
            });
          }
          const socketProto = socketProtocol.get(socket) || 1;
          const adapted = adaptRemoteResponse(payload, {
            protocol: socketProto,
            capabilities: socketCapabilities.get(socket) ?? selectCapabilities(null, socketProto),
            coreRevision: serverState.coreRevision,
            deliverCore: true, // a WS state:updated frame IS the authoritative core push
            sessionId: sessionId || "",
            registry,
            stripShareUrls: isAuxiliaryOrigin || Boolean(sessionId && activeSessions.get(sessionId)?.deviceId),
            confinedPhone: phoneSockets.has(socket),
          });
          sendStateFrame(socket, JSON.stringify({ type: "state:updated", payload: adapted }));
          // Only protocol-2 sockets fetch details; a legacy socket carries the full
          // payload and never registers interests, so this is a no-op for it.
          pushResourceInvalidations(socket, rawPayload);
        }
      }),
      runtime.on("terminal:data", (payload: unknown) => routeTerminalFrame("terminal:data", payload)),
      // terminal:exit is filtered exactly like terminal:data — the runtime folds
      // the exit notice into replay so an unsubscribed/hidden pane still sees it on
      // a later subscribe. See routeTerminalFrame.
      runtime.on("terminal:exit", (payload: unknown) => routeTerminalFrame("terminal:exit", payload)),
      // A removed panel (destroy, or a never-created failed spawn) must be pruned
      // from every socket's live set. Otherwise the id lingers subscribed: a
      // recreated same-id panel would stream live with no fresh replay, and a
      // resubscribe would skip replay because the id is still present.
      runtime.on("terminal:removed", (payload: unknown) => {
        const sessionId = String((payload as { sessionId?: unknown })?.sessionId || "");
        if (!sessionId) return;
        for (const socket of sockets) {
          const routing = socketRouting.get(socket);
          // Only touch (and notify) sockets that actually had it subscribed.
          if (!routing?.sessions.delete(sessionId)) continue;
          // Tell the client we dropped the id from its live routing set. Without
          // this the client keeps the id in its own subscription memory, so a
          // debounced remove+recreate of the SAME id computes an unchanged desired
          // set and never re-subscribes — the recreated pane's stream would stay
          // frozen. On receipt the client forgets the id and re-subscribes if it
          // still renders it (harmless if the pane is truly gone: the resubscribe
          // is rejected server-side and the next sync unsubscribes it).
          if (socket.readyState === socket.OPEN) {
            checkedSend(socket, JSON.stringify({ type: "terminal:removed", payload: { sessionId } }));
          }
        }
      }),
      // Live push progress (streamed git output, incl. pre-push hook). Broadcast
      // to all authed sockets like ssh:*/docker:* — the git state it mirrors is
      // already pushed to every client via state:updated.
      runtime.on("git:push-progress", (payload: unknown) => broadcast({ type: "git:push-progress", payload })),
      runtime.on("ssh:auth-prompt", (payload: unknown) => routeSshPromptEvent("ssh:auth-prompt", payload)),
      runtime.on("ssh:auth-prompt-cancel", (payload: unknown) =>
        routeSshPromptEvent("ssh:auth-prompt-cancel", payload),
      ),
      runtime.on("ssh:host-key-change", (payload: unknown) => routeSshPromptEvent("ssh:host-key-change", payload)),
      runtime.on("ssh:state", (payload: unknown) => broadcast({ type: "ssh:state", payload })),
      runtime.on("ssh:connection-state", (payload: unknown) => {
        routeSshSessionEvent("ssh:connection-state", payload);
      }),
      // Notification history is per-viewer, so this is deliberately NOT a
      // broadcast: a client bound to another profile never saw the removed
      // workspace and its own history must not be touched. Unauthenticated /
      // unbound sockets have no resolvable profile and are skipped.
      runtime.on(NOTIFICATION_TARGET_REMOVED_CHANNEL, (payload: unknown) => {
        const eventProfileId = String((payload as { profileId?: unknown })?.profileId || "");
        if (!eventProfileId) return;
        const serialized = JSON.stringify({ type: NOTIFICATION_TARGET_REMOVED_CHANNEL, payload });
        for (const socket of sockets) {
          const clientSessionId = socketSession.get(socket);
          if (!clientSessionId) continue;
          if (registry.get(clientSessionId)?.profileId !== eventProfileId) continue;
          checkedSend(socket, serialized);
        }
      }),
      // Profile-scoped for the same reason: a client bound to another profile
      // never saw the workspace whose agent was approved, so the entry would be
      // noise in its history.
      runtime.on(APPROVAL_RECORDED_CHANNEL, (payload: unknown) => {
        const eventProfileId = String((payload as { profileId?: unknown })?.profileId || "");
        if (!eventProfileId) return;
        const serialized = JSON.stringify({ type: APPROVAL_RECORDED_CHANNEL, payload });
        for (const socket of sockets) {
          const clientSessionId = socketSession.get(socket);
          if (!clientSessionId) continue;
          if (registry.get(clientSessionId)?.profileId !== eventProfileId) continue;
          checkedSend(socket, serialized);
        }
      }),
      // The result of a background closed-PR cleanup: to every client bound to the
      // profile that owns the Azure workspace — the phone that started it may not
      // be the one still watching — and to no other. A mobile session is confined
      // to its profile, so it never learns another profile's workspace names.
      runtime.on(AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL, (payload: unknown) => {
        const eventProfileId = String((payload as { profileId?: unknown })?.profileId || "");
        if (!eventProfileId) return;
        const serialized = JSON.stringify({ type: AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL, payload });
        for (const socket of sockets) {
          const clientSessionId = socketSession.get(socket);
          if (!clientSessionId) continue;
          if (registry.get(clientSessionId)?.profileId !== eventProfileId) continue;
          checkedSend(socket, serialized);
        }
      }),
      runtime.on(CLOSED_PR_CLEANUP_FINISHED_CHANNEL, (payload: unknown) => {
        const eventProfileId = String((payload as { profileId?: unknown })?.profileId || "");
        if (!eventProfileId) return;
        const serialized = JSON.stringify({ type: CLOSED_PR_CLEANUP_FINISHED_CHANNEL, payload });
        for (const socket of sockets) {
          const clientSessionId = socketSession.get(socket);
          if (!clientSessionId) continue;
          if (registry.get(clientSessionId)?.profileId !== eventProfileId) continue;
          checkedSend(socket, serialized);
        }
      }),
      // The result of a long runtime operation: to every client bound to the profile it was accepted
      // in and to no other, so a mobile session never learns another profile's task.
      runtime.on(AUTOMATION_RUN_FINISHED_CHANNEL, (payload: unknown) => {
        const profileId = String((payload as { profileId?: unknown })?.profileId || "");
        if (!profileId) return;
        const serialized = JSON.stringify({ type: AUTOMATION_RUN_FINISHED_CHANNEL, payload });
        for (const socket of sockets) {
          const clientSessionId = socketSession.get(socket);
          if (clientSessionId && registry.get(clientSessionId)?.profileId === profileId)
            checkedSend(socket, serialized);
        }
      }),
      runtime.on(OPERATION_FINISHED_CHANNEL, (payload: unknown) => {
        const eventProfileId = String((payload as { profileId?: unknown })?.profileId || "");
        if (!eventProfileId) return;
        const serialized = JSON.stringify({ type: OPERATION_FINISHED_CHANNEL, payload });
        for (const socket of sockets) {
          const clientSessionId = socketSession.get(socket);
          if (!clientSessionId) continue;
          if (registry.get(clientSessionId)?.profileId !== eventProfileId) continue;
          checkedSend(socket, serialized);
        }
      }),
      // The outcome of a review Git operation: to every client bound to the
      // profile that owns the workspace, and to no other — the phone that started
      // it may not be the one still watching, and a mobile session never learns
      // another profile's workspaces or commits.
      runtime.on(REVIEW_GIT_OPERATION_CHANNEL, (payload: unknown) => {
        const eventProfileId = String((payload as { profileId?: unknown })?.profileId || "");
        if (!eventProfileId) return;
        const serialized = JSON.stringify({ type: REVIEW_GIT_OPERATION_CHANNEL, payload });
        for (const socket of sockets) {
          const clientSessionId = socketSession.get(socket);
          if (!clientSessionId) continue;
          if (registry.get(clientSessionId)?.profileId !== eventProfileId) continue;
          checkedSend(socket, serialized);
        }
      }),
      // SSH file transfer progress and outcome: only to clients bound to the profile the transfer belongs to.
      ...[SSH_FILE_TRANSFER_PROGRESS_CHANNEL, SSH_FILE_TRANSFER_FINISHED_CHANNEL].map((channel) =>
        runtime.on(channel, (payload: unknown) => {
          const eventProfileId = String((payload as { profileId?: unknown })?.profileId || "");
          if (!eventProfileId) return;
          const serialized = JSON.stringify({ type: channel, payload });
          for (const socket of sockets) {
            const clientSessionId = socketSession.get(socket);
            if (!clientSessionId) continue;
            if (registry.get(clientSessionId)?.profileId !== eventProfileId) continue;
            checkedSend(socket, serialized);
          }
        }),
      ),
    ];
    return unsubscribe;
  }

  function startHeartbeat() {
    // Drop dead WebSocket clients: each tick we ping every connection and bump
    // its missed-pong counter. Pong handlers reset it. Only after
    // WS_HEARTBEAT_MAX_MISSED consecutive ticks with no pong do we terminate —
    // that handles NAT boxes silently dropping the connection (the counter
    // climbs) without punishing real clients for a single 20s network blip.
    // Without this, a leaked-token attacker reusing an idle channel would
    // never be evicted by token regeneration alone.
    const heartbeat = setInterval(() => {
      for (const ws of sockets) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const missed = (ws as any).missedPongs ?? 0;
        if (missed >= wsHeartbeatMaxMissed) {
          log.warn("WebSocket heartbeat timeout — terminating client", {
            sessionRef: remoteSessionRef(socketSession.get(ws) || ""),
            missedPongs: missed,
            remaining: Math.max(0, sockets.size - 1),
          });
          sockets.delete(ws);
          ws.terminate();
          continue;
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (ws as any).missedPongs = missed + 1;
        try {
          ws.ping();
        } catch {
          // Ping on a half-closed socket throws; the next tick will reap it
          // once missedPongs crosses the threshold.
        }
      }
    }, wsHeartbeatIntervalMs);
    return heartbeat;
  }

  function startStallSweep() {
    // Stall sweep: the ONLY place a healthy socket's backlog is turned into a
    // close. A filtered socket whose live backlog sits above the watermark
    // without draining for the grace window is a genuinely stalled consumer —
    // close it (1013) so it reconnects and recovers via bounded replay. Any
    // shrinking backlog resets the clock. A single large frame never lands here:
    // it drains and the backlog returns below the watermark. Drain times are
    // recorded as telemetry when a backlogged socket clears.
    const stallSweep = setInterval(() => {
      const now = Date.now();
      for (const ws of sockets) {
        const routing = socketRouting.get(ws);
        if (!routing || routing.mode !== "filtered" || routing.congested) continue;
        const liveBacklog = Math.max(0, socketBufferedAmount(ws) - (routing.exemptBytes || 0));
        telemetry.recordBacklog(liveBacklog);
        const decision = socketStallDecision({
          liveBacklog,
          prevLiveBacklog: routing.lastLiveBacklog,
          backlogSince: routing.backlogSince,
          now,
          thresholdBytes: SOCKET_STALL_THRESHOLD_BYTES,
          graceMs: socketStallGraceMs,
        });
        // Total time-to-drain telemetry rides backlogEnteredAt (see
        // drainTelemetryTransition) — stamped once on the first crossing, never
        // reset on a mere shrink, so a stepwise drain reports the full span.
        const drain = drainTelemetryTransition({
          backlogEnteredAt: routing.backlogEnteredAt,
          backloggedNow: decision.backlogSince !== null,
          now,
        });
        if (drain.drainMs !== null) telemetry.recordDrainMs(drain.drainMs);
        routing.backlogEnteredAt = drain.backlogEnteredAt;
        routing.backlogSince = decision.backlogSince;
        routing.lastLiveBacklog = liveBacklog;
        if (decision.trip) {
          log.warn("WebSocket stalled — no drain progress over grace window", {
            sessionRef: remoteSessionRef(socketSession.get(ws) || ""),
            liveBacklog,
            graceMs: socketStallGraceMs,
          });
          markCongested(ws, liveBacklog, 0);
        }
      }
    }, socketStallSweepMs);
    return stallSweep;
  }

  function startTelemetryLog() {
    // Periodic telemetry summary — trends, never a gate. Emitted only when there
    // has been state-delivery activity so an idle server stays quiet.
    const telemetryLog = setInterval(() => {
      if (!telemetry.hasActivity()) return;
      log.debug("remote state delivery telemetry", telemetry.snapshot());
    }, 60_000);
    return telemetryLog;
  }

  return {
    telemetry,
    socketRouting,
    broadcast,
    rebuildWorkspaceProfiles,
    handleWebSocketUpgradeRequest,
    subscribeRuntime,
    startHeartbeat,
    startStallSweep,
    startTelemetryLog,
  };
}
