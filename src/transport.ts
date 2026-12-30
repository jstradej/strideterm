import {
  REVIEW_PR_REVIEWER_ACTIONS_CAPABILITY,
  REVIEW_PR_TEAM_REVIEWERS_CAPABILITY,
} from "../electron/shared/review-pr-actions.js";

import {
  AUTOMATION_RUN_FINISHED_CHANNEL,
  automationRunFinishedSchema,
} from "../electron/shared/automation-events-channel.js";
import type {
  StridetermAPI,
  TerminalDataPayload,
  TerminalReplayPayload,
  TerminalExitPayload,
  GitPushProgressPayload,
  TerminalReplayClaim,
} from "../electron/shared/ipc-bridge.js";

import {
  SSH_FILE_TRANSFER_FINISHED_CHANNEL,
  SSH_FILE_TRANSFER_PROGRESS_CHANNEL,
  sshFileTransferFinishedSchema,
  sshFileTransferProgressSchema,
} from "../electron/shared/ssh-file-events.js";
import { REVIEW_GIT_OPERATION_CHANNEL, reviewGitOperationEventSchema } from "../electron/shared/review-git-events.js";
import {
  AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL,
  azureClosedPrCleanupFinishedSchema,
} from "../electron/shared/azure-closed-pr-cleanup-events.js";
import {
  CLOSED_PR_CLEANUP_FINISHED_CHANNEL,
  closedPrCleanupFinishedSchema,
} from "../electron/shared/closed-pr-cleanup-events.js";

import type { WindowBackend } from "../electron/shared/peers.js";
import { OPERATION_FINISHED_CHANNEL, operationFinishedSchema } from "../electron/shared/operation-events.js";
import type { WsGitInterest } from "../electron/backend/ipc-schemas.js";

import type { SshAuthRequest, SshAuthPromptCancel, SshConnectionState } from "../electron/shared/types/ssh.js";

import { APPROVAL_RECORDED_CHANNEL, approvalRecordedSchema } from "../electron/shared/approval-events.js";

import {
  NOTIFICATION_TARGET_REMOVED_CHANNEL,
  notificationTargetRemovedSchema,
} from "../electron/shared/notification-lifecycle.js";

import { rlog } from "./lib/renderer-log.js";

import {
  type CoreState,
  type Handler,
  type ConnectionStatePayload,
  type RemoteTerminalReadyRequest,
  type TerminalReadyReason,
  terminalReadyReason,
  type RemoteTerminalReadyResult,
  TERMINAL_READY_MAX_DISPATCH_ATTEMPTS,
  resolveRemoteSelection,
  type RemotePanelSelectionDetail,
  type SshTestStatePayload,
  REMOTE_PANEL_SELECTION_EVENT,
  REMOTE_PANEL_SELECTION_READY_EVENT,
  REMOTE_PANEL_SELECTION_READY_TIMEOUT_MS,
  type Transport,
  type RemoteIssueOptions,
  type RemoteError,
  type WsMessage,
  type RemoteTransportShared,
  type SessionLostReason,
} from "./transport-types.js";
import { createRemoteMethods } from "./transport-remote-methods.js";
import { createRemoteFetch } from "./transport-remote-fetch.js";
import { createEventHub, bindElectronTransport } from "./transport-electron.js";
import {
  type RemoteSocketEventMap,
  type RemoteSocket,
  type RemoteTransportIo,
  SOCKET_CONNECTING,
  SOCKET_OPEN,
  SOCKET_CLOSING,
  SOCKET_CLOSED,
  createWebRemoteIo,
  type PeerBridge,
  createPeerRemoteIo,
} from "./transport-remote-io.js";
export {
  type RemoteRequestInit,
  type RemoteResponse,
  type RemoteSocketEventMap,
  type RemoteSocket,
  type RemoteTransportIo,
  createWebRemoteIo,
  type PeerBridge,
  createPeerRemoteIo,
} from "./transport-remote-io.js";
export {
  type CoreState,
  type TerminalReadyReason,
  type RemoteRequestIssue,
  resolveRemoteSelection,
  type RemotePanelSelectionDetail,
  type SshTestStatus,
  type SshTestStatePayload,
  type ResourceDetail,
  type ResourceInvalidate,
  type Transport,
  type CallableTransport,
  type TransportPayload,
} from "./transport-types.js";

export function createRemoteTransport(
  io: RemoteTransportIo = createWebRemoteIo(),
  options: { nativeShell?: boolean } = {},
): Transport {
  const nativeShell = options.nativeShell === true;
  const listeners = createEventHub();
  const remoteClientId = io.clientId;

  function readHost(): { postMessage?: (message: string) => void } | undefined {
    if (nativeShell) return undefined;
    return (window as unknown as Record<string, unknown>).StridetermHost as
      { postMessage?: (message: string) => void } | undefined;
  }

  const mobileHost = readHost();
  let dashboardBackChallenge: string | null = null;
  let dashboardOpen = false;
  let dashboardBackHandler: (() => void) | null = null;

  function postDashboardBackState(): void {
    if (dashboardBackChallenge) {
      postHost({ type: "dashboard-back-state", challenge: dashboardBackChallenge, open: dashboardOpen });
    }
  }

  let lastPostedConnectionState = "";
  let connectionGeneration = 0;
  const pendingTerminalReady = new Map<number, RemoteTerminalReadyRequest>();
  const terminalReadyDispatchAttempts = new Map<number, number>();
  /** What the renderer last said it is still waiting for, per pending request — names a timeout. */
  const terminalReadyWaitReasons = new Map<number, TerminalReadyReason>();
  let selectedRemoteTarget: RemoteTerminalReadyRequest["target"] | null = null;
  /** A readiness request was refused only because the current socket had not opened yet. */
  let terminalReadyAwaitingSocket = false;
  function emitConnectionState(payload: ConnectionStatePayload): void {
    if (!payload.connected) invalidateTerminalReady("disconnected");
    const currentPayload = { ...payload, connectionGeneration };
    listeners.connectionState.forEach((handler) => handler(currentPayload));
    const hostPayload = {
      type: "connection-state",
      connected: currentPayload.connected,
      reconnecting: Boolean(currentPayload.reconnecting),
      connectionGeneration,
      ...(typeof currentPayload.attempt === "number" && Number.isFinite(currentPayload.attempt)
        ? { attempt: Math.max(0, Math.min(1_000, Math.trunc(currentPayload.attempt))) }
        : {}),
      ...(typeof currentPayload.code === "number" && Number.isFinite(currentPayload.code)
        ? { code: Math.trunc(currentPayload.code) }
        : {}),
    };
    const serialized = JSON.stringify(hostPayload);
    if (serialized !== lastPostedConnectionState) {
      lastPostedConnectionState = serialized;
      postHost(hostPayload);
    }
  }

  /**
   * The same failures as `createRemoteIssue` words them for the web and phone clients, in terms of a window
   * of the desktop app that shows another computer's profile. Nothing here may tell the person to reload a
   * page, paste a token or reopen a terminal from an app.
   */
  function describePeerIssue({ kind, statusCode, message }: { kind?: string; statusCode: number; message: string }): {
    message: string;
    hint: string;
  } {
    if (statusCode === 401) {
      return {
        message: "The other computer did not accept this window.",
        hint: "Reconnect the window, or pair this desktop again from Profiles.",
      };
    }
    if (statusCode === 423 && /temporarily paused/i.test(message)) {
      return { message: "Access to the other computer is temporarily paused.", hint: "" };
    }
    if (statusCode === 403) return { message: message || "The other computer refused that.", hint: "" };
    if ([502, 503, 504, 530].includes(statusCode)) {
      return { message: "The other computer is temporarily unavailable.", hint: "It should come back on its own." };
    }
    if (kind === "ws-closed" || kind === "ws-error") {
      return { message: "The connection to the other computer was lost.", hint: "" };
    }
    if (kind === "network") {
      return {
        message: "Cannot reach the other computer right now.",
        hint: "Check that strIDEterm is running there and that both computers are on the same network.",
      };
    }
    return { message: message || "The connection to the other computer failed.", hint: "" };
  }

  /**
   * The server answers every failure as `{"error":"<sentence>"}` — see `json()` in
   * `electron/backend/remote-server.ts`. This pulls the sentence out.
   *
   * WHY IT HAS TO. The HTTP path passes `await response.text()` as `rawMessage`, i.e. the whole
   * response BODY, and any status without its own branch below fell straight through to
   * `message = rawMessage`. So the banner rendered the raw envelope —
   * `{"error":"Mobile sessions cannot switch profiles"}` — braces, quotes and all, as one unbroken
   * token that a phone-width column cannot wrap. Three problems in one string: it looks like the app
   * leaked its plumbing, it stretches the layout, and the one part a person can act on is buried in
   * punctuation.
   *
   * Anything that is not that shape is returned unchanged, so a plain-text body, a proxy's HTML
   * error page or an empty body all behave exactly as before.
   */
  function unwrapServerError(rawBody: string): string {
    const trimmed = String(rawBody || "").trim();
    if (!trimmed.startsWith("{")) return trimmed;
    try {
      const parsed = JSON.parse(trimmed) as { error?: unknown; message?: unknown };
      const sentence = parsed?.error ?? parsed?.message;
      return typeof sentence === "string" && sentence.trim() ? sentence.trim() : trimmed;
    } catch {
      // Body that starts like JSON and is not. Better the raw text than nothing.
      return trimmed;
    }
  }

  /**
   * Turns a transport failure into something a person can read and act on.
   *
   * Two fields, deliberately. `message` says what happened; `hint` says what to do about it, and is
   * empty when there is genuinely nothing — a banner that ends every failure with advice is a banner
   * whose advice stops being read. The 403 below is the case that prompted all of this: it is the
   * server refusing a profile switch inside a mobile session (by design — the ticket is minted for
   * one profile), and the phone's own menu is where that switch actually lives.
   */
  function createRemoteIssue({
    kind,
    statusCode = 0,
    rawMessage = "",
    recoverable = true,
  }: RemoteIssueOptions = {}): RemoteError {
    const normalizedMessage = unwrapServerError(rawMessage);
    let message = normalizedMessage;
    let hint = "";

    if (nativeShell) {
      ({ message, hint } = describePeerIssue({ kind, statusCode, message: normalizedMessage }));
    } else if (statusCode === 401) {
      message = "Remote token is missing or invalid.";
      hint = "Open this terminal again from the strIDEterm app to get a fresh one.";
    } else if (statusCode === 403 && /cannot switch profiles/i.test(normalizedMessage)) {
      // Not a fault, and the old banner made it look like one. Each mobile session is scoped to the
      // profile its ticket was minted for, so the switch is a new session rather than a request.
      message = "This session is tied to one profile.";
      hint = "Pick the other profile in the strIDEterm app — pull down the handle at the top of the screen.";
    } else if (statusCode === 403) {
      message = normalizedMessage || "The desktop refused that.";
      hint = "This phone may not be approved for it. Check the pairing on the desktop.";
    } else if (statusCode === 423 && /temporarily paused/i.test(normalizedMessage)) {
      message = "Remote UI access is temporarily paused on the desktop.";
      hint = "Ask someone at the desktop to resume access.";
    } else if (statusCode === 530 || /origin has been unregistered from argo tunnel/i.test(normalizedMessage)) {
      message = "Cloudflare tunnel is no longer connected to the desktop app.";
      hint = "Recreate the tunnel from the desktop app.";
    } else if ([502, 503, 504].includes(statusCode)) {
      message = "Remote workspace is temporarily unavailable. The desktop app or its local server may be restarting.";
      hint = "It should come back on its own. Reconnect if it does not.";
    } else if (kind === "ws-closed" || kind === "ws-error") {
      message = "Remote connection was lost. The desktop app or tunnel may have stopped.";
    } else if (kind === "network") {
      message = "Cannot reach the desktop right now.";
      hint = "Check that strIDEterm is running there and that this device is online.";
    } else if (!message) {
      message = "Remote connection failed.";
    }

    const error = new Error(message) as RemoteError;
    error.isRemoteTransport = true;
    error.statusCode = statusCode;
    error.kind = kind || "request-failed";
    error.recoverable = recoverable;
    error.rawMessage = normalizedMessage;
    error.hint = hint;
    return error;
  }

  const reconnectBaseDelayMs = 500;
  const reconnectMaxDelayMs = 10_000;
  const webSocketConnectTimeoutMs = 10_000;
  const maxConsecutiveConnectTimeouts = 3;
  // An upgrade the server refuses can still look like a socket that OPENED: behind the phone's e2e
  // proxy the upgrade is accepted locally and closed afterwards ("unauthorized"). So "open" is not
  // evidence of a healthy connection. A socket counts as healthy once the server has said something
  // or it has stayed up this long; only then is the reconnect backoff / auth-close count forgiven.
  const webSocketStableMs = 5_000;
  const maxConsecutiveAuthCloses = 3;
  const pendingWsMessages: WsMessage[] = [];
  let ws: RemoteSocket | null = null;
  let reconnectTimer = 0;
  let webSocketConnectTimer = 0;
  let reconnectAttempt = 0;
  let consecutiveConnectTimeouts = 0;
  let consecutiveAuthCloses = 0;
  let openedOnce = false;
  const WAKE_PROBE_ATTEMPTS = 3;
  const WAKE_PROBE_TIMEOUT_MS = 2_500;
  const WAKE_PROBE_RETRY_DELAYS_MS = [250, 500];
  let wakeProbeEpoch = 0;
  let activeWakeProbe: { epoch: number; controller: AbortController | null } | null = null;
  // The complete set of terminal sessions this client currently renders. We
  // remember it so the subscription can be re-sent verbatim after every
  // reconnect (the server drops per-socket subscriptions on close). Empty until
  // the visibility owner sends the first set, so the socket stays in the
  // server's legacy (full-broadcast) mode until then.
  let lastTerminalSubscription: string[] = [];
  let hasSubscribedTerminals = false;
  let terminalHaveProvider: ((sessionId: string) => TerminalReplayClaim | null) | null = null;
  // Replays that arrived while nothing listened (the server may push one as soon as the socket opens).
  // The server counts them as delivered, so the next subscribe has to ask for them again.
  const missedReplays = new Set<string>();

  // Timing marks of the current socket, in `performance.now()` milliseconds. Durations and sizes only.
  let socketTiming = { startedAt: 0, openedAt: 0, subscribedAt: 0, reconnect: false, reported: false };
  const replayMarks = new Map<string, { receivedAt: number; chars: number; delta: boolean }>();

  /** Sends the remembered subscription; `replay` names ids to replay in full again. */
  function sendTerminalSubscribe(socket: RemoteSocket, replay: string[] = []): void {
    const forced = new Set([...replay, ...lastTerminalSubscription.filter((id) => missedReplays.has(id))]);
    missedReplays.clear();
    const have = terminalHaveProvider
      ? lastTerminalSubscription.flatMap((sessionId) => {
          const claim = forced.has(sessionId) ? null : terminalHaveProvider!(sessionId);
          return claim ? [{ sessionId, epoch: claim.epoch, seq: claim.seq }] : [];
        })
      : undefined;
    socketTiming.subscribedAt ||= performance.now();
    socket.send(
      JSON.stringify({
        type: "terminal:subscribe",
        sessionIds: lastTerminalSubscription,
        ...(forced.size ? { replay: [...forced] } : {}),
        ...(have ? { have } : {}),
      }),
    );
  }

  function noteTerminalReplayParsed(sessionId: string): void {
    const mark = replayMarks.get(sessionId);
    const timing = socketTiming;
    if (!mark || timing.reported || !timing.openedAt || nativeShell) return;
    timing.reported = true;
    const since = (at: number) => Math.max(0, Math.round(at - timing.openedAt));
    const report = {
      reconnect: timing.reconnect,
      delta: mark.delta,
      chars: mark.chars,
      // Clamped to what the desktop accepts: a page can live longer than a day.
      pageMs: Math.min(86_400_000, Math.max(0, Math.round(timing.openedAt))),
      openMs: Math.max(0, Math.round(timing.openedAt - timing.startedAt)),
      ...(timing.subscribedAt ? { subscribeMs: since(timing.subscribedAt) } : {}),
      replayMs: since(mark.receivedAt),
      parsedMs: since(performance.now()),
    };
    // A new message type: an app that does not know it logs one ignored message and nothing else.
    postHost({ type: "terminal-timing", connectionGeneration, ...report });
    if (ws?.readyState === SOCKET_OPEN) ws.send(JSON.stringify({ type: "client:terminal-timing", ...report }));
  }
  // The complete set of slim-core detail resources this client currently
  // renders — re-sent verbatim after every reconnect (the server drops
  // per-socket interests on close), so a fresh socket re-primes its
  // invalidations. Empty until the first pane declares interest.
  let lastResourceInterest: string[] = [];
  let hasDeclaredInterest = false;
  const desiredGitInterests = new Map<string, Omit<WsGitInterest, "type">>();

  // Slim-core protocol version this client speaks. Advertised on the WS upgrade
  // (?sp=) and every HTTP request (X-Strideterm-State-Protocol), so the server
  // serves this tab the RemoteStateV2 core + detail resources rather than a full
  // desktop payload.
  const STATE_PROTOCOL = 2;
  // Capabilities this client can use. Advertised alongside the protocol version
  // (WS `?caps=`, HTTP `X-Strideterm-Capabilities`); the server intersects them
  // with what it supports and selects the response contract accordingly.
  const STATE_CAPABILITIES = [
    "remote-core-v2",
    "resource-details-v1",
    REVIEW_PR_REVIEWER_ACTIONS_CAPABILITY,
    REVIEW_PR_TEAM_REVIEWERS_CAPABILITY,
  ];
  // Highest coreRevision this client has received (bootstrap or WS). Echoed back
  // on the WS `?rev=` so a reconnecting socket only gets a catch-up when the
  // server has newer state (bootstrap→WS handoff). -1 until the first snapshot.
  let lastCoreRevision = -1;
  let selectedProfileId: string | null = null;
  let selectedWorkspaceId: string | null = null;
  let selectedWorkspaceSnapshotId: string | null = null;
  let targetSelectionGeneration = 0;
  let activeTargetSelection: { requestId: number; controller: AbortController } | null = null;
  let cancelActiveBrowse: (() => void) | null = null;
  // The FIRST WS is created synchronously at construction — before the HTTP
  // bootstrap has recorded a revision — so its URL cannot carry `?rev=` and the
  // server holds bootstrap-once. Once we DO have a revision we send it as a
  // `state:sync` message so the server catches us up on anything that changed in
  // the [bootstrap, WS-open] window (no missed-update gap). Reconnects carry
  // `?rev=` in the URL, so this one-shot handoff only covers the first socket.
  let firstSocketNeedsSync = true;
  function maybeSendStateSync(): void {
    if (!firstSocketNeedsSync || lastCoreRevision < 0) return;
    const current = ws;
    if (current?.readyState !== SOCKET_OPEN) return;
    firstSocketNeedsSync = false;
    current.send(JSON.stringify({ type: "state:sync", rev: lastCoreRevision }));
  }
  function postHost(message: Record<string, unknown>): void {
    try {
      readHost()?.postMessage?.(JSON.stringify(message));
    } catch {
      /* The native viewer may have closed. */
    }
  }

  function sameTerminalReadyRequest(a: RemoteTerminalReadyRequest, b: RemoteTerminalReadyRequest): boolean {
    return (
      a.requestId === b.requestId &&
      a.documentEpoch === b.documentEpoch &&
      a.openAttempt === b.openAttempt &&
      a.connectionGeneration === b.connectionGeneration &&
      a.target.profileId === b.target.profileId &&
      a.target.workspaceId === b.target.workspaceId &&
      a.target.panelId === b.target.panelId
    );
  }

  function postTerminalReady(result: RemoteTerminalReadyResult): void {
    const { reason, ...answer } = result;
    postHost({ type: "terminal-ready", ...answer, ...(!answer.ready && reason ? { reason } : {}) });
  }

  function forgetTerminalReady(requestId: number): void {
    pendingTerminalReady.delete(requestId);
    terminalReadyDispatchAttempts.delete(requestId);
    terminalReadyWaitReasons.delete(requestId);
  }

  function invalidateTerminalReady(reason: TerminalReadyReason): void {
    for (const request of pendingTerminalReady.values()) {
      postTerminalReady({ ...request, ready: false, viewKind: "empty-state", reason });
    }
    pendingTerminalReady.clear();
    terminalReadyDispatchAttempts.clear();
    terminalReadyWaitReasons.clear();
  }

  /** Why this transport cannot vouch for `request` right now, or null when it can. */
  function terminalReadyRefusal(request: RemoteTerminalReadyRequest): TerminalReadyReason | null {
    if (request.connectionGeneration !== connectionGeneration) return "stale-generation";
    if (ws?.readyState !== SOCKET_OPEN) {
      return ws?.readyState === SOCKET_CONNECTING ? "socket-connecting" : "socket-closed";
    }
    if (
      !selectedRemoteTarget ||
      selectedRemoteTarget.profileId !== request.target.profileId ||
      selectedRemoteTarget.workspaceId !== request.target.workspaceId ||
      selectedRemoteTarget.panelId !== request.target.panelId
    ) {
      return "target-mismatch";
    }
    return null;
  }

  function dispatchTerminalReadyRequest(request: RemoteTerminalReadyRequest): void {
    if (pendingTerminalReady.get(request.requestId) !== request) return;
    const attempts = (terminalReadyDispatchAttempts.get(request.requestId) || 0) + 1;
    terminalReadyDispatchAttempts.set(request.requestId, attempts);
    if (attempts > TERMINAL_READY_MAX_DISPATCH_ATTEMPTS) {
      const reason =
        terminalReadyWaitReasons.get(request.requestId) === "replay-pending" ? "replay-timeout" : "timeout";
      forgetTerminalReady(request.requestId);
      rlog("warn", "remote terminal readiness timed out", {
        requestId: request.requestId,
        connectionGeneration: request.connectionGeneration,
        attempts: attempts - 1,
        reason,
      });
      postTerminalReady({ ...request, ready: false, viewKind: "empty-state", reason });
      return;
    }
    window.dispatchEvent(
      new CustomEvent("strideterm:remote-terminal-ready-request", {
        detail: {
          ...request,
          respond: (ready: boolean, viewKind: RemoteTerminalReadyResult["viewKind"], reason?: TerminalReadyReason) =>
            acceptTerminalReadyResult({ ...request, ready, viewKind, reason }),
          // The renderer is holding the request on purpose; the next dispatch asks again.
          waiting: (reason: TerminalReadyReason) => {
            const known = terminalReadyReason(reason);
            if (known && pendingTerminalReady.get(request.requestId) === request) {
              terminalReadyWaitReasons.set(request.requestId, known);
            }
          },
        },
      }),
    );
    window.setTimeout(() => dispatchTerminalReadyRequest(request), 300);
  }

  function isTerminalReadyRequest(
    value: unknown,
  ): value is RemoteTerminalReadyRequest & Partial<Pick<RemoteTerminalReadyResult, "ready" | "viewKind">> {
    if (!value || typeof value !== "object") return false;
    const candidate = value as Partial<RemoteTerminalReadyRequest>;
    const target = candidate.target;
    return (
      Number.isSafeInteger(candidate.requestId) &&
      Number.isSafeInteger(candidate.documentEpoch) &&
      Number.isSafeInteger(candidate.openAttempt) &&
      Number.isSafeInteger(candidate.connectionGeneration) &&
      !!target &&
      typeof target.profileId === "string" &&
      (typeof target.workspaceId === "string" || target.workspaceId === null) &&
      (typeof target.panelId === "string" || target.panelId === null)
    );
  }

  function acceptTerminalReadyResult(value: unknown): void {
    if (!value || typeof value !== "object") return;
    const result = value as Partial<RemoteTerminalReadyResult>;
    if (!isTerminalReadyRequest(result) || typeof result.ready !== "boolean") return;
    if (result.viewKind !== "terminal" && result.viewKind !== "nonterminal" && result.viewKind !== "empty-state")
      return;
    const pending = pendingTerminalReady.get(result.requestId);
    if (!pending || !sameTerminalReadyRequest(pending, result)) return;
    const refusal = result.ready ? terminalReadyRefusal(pending) : null;
    const ready = result.ready && !refusal;
    forgetTerminalReady(result.requestId);
    postTerminalReady({
      ...pending,
      ready,
      viewKind: result.viewKind,
      ...(ready ? {} : { reason: refusal ?? terminalReadyReason((value as { reason?: unknown }).reason) }),
    });
  }

  function noteCoreRevision(state: unknown): void {
    const stateRecord = state as {
      remoteClient?: { profileId?: string; activeWorkspaceId?: string };
      workspace?: { workspace?: { id?: unknown } | null; project?: { id?: unknown } | null } | null;
    };
    const selection = stateRecord?.remoteClient;
    const nextProfileId = typeof selection?.profileId === "string" && selection.profileId ? selection.profileId : null;
    const nextWorkspaceId =
      typeof selection?.activeWorkspaceId === "string" && selection.activeWorkspaceId
        ? selection.activeWorkspaceId
        : null;
    if (cancelActiveBrowse && (nextProfileId !== selectedProfileId || nextWorkspaceId !== selectedWorkspaceId)) {
      cancelActiveBrowse();
    }
    selectedProfileId = nextProfileId;
    selectedWorkspaceId = nextWorkspaceId;
    const scopedWorkspace = stateRecord?.workspace?.workspace || stateRecord?.workspace?.project;
    selectedWorkspaceSnapshotId = typeof scopedWorkspace?.id === "string" ? scopedWorkspace.id : null;
    const { target: nextTarget, workspaceName, panelName, sessionInfo } = resolveRemoteSelection(state);
    const panelId = nextTarget.panelId;
    if (
      selectedRemoteTarget &&
      (selectedRemoteTarget.profileId !== nextTarget.profileId ||
        selectedRemoteTarget.workspaceId !== nextTarget.workspaceId ||
        selectedRemoteTarget.panelId !== nextTarget.panelId)
    ) {
      invalidateTerminalReady("target-changed");
    }
    selectedRemoteTarget = nextTarget;
    if (selection?.profileId)
      postHost({
        type: "selection-changed",
        profileId: selection.profileId,
        workspaceId: selection.activeWorkspaceId || null,
        ...(workspaceName ? { workspaceName } : {}),
        ...(panelId ? { panelId } : {}),
        ...(panelName ? { panelName } : {}),
        ...(sessionInfo ? { sessionInfo } : {}),
      });
    const rev = (state as { coreRevision?: unknown })?.coreRevision;
    if (typeof rev === "number" && rev > lastCoreRevision) lastCoreRevision = rev;
    // A freshly-recorded revision may be the one the first socket was waiting to
    // hand off (bootstrap completed after the socket opened).
    maybeSendStateSync();
  }

  function buildWsParams(): Record<string, string> {
    const params: Record<string, string> = {
      clientId: remoteClientId,
      sp: String(STATE_PROTOCOL),
      caps: STATE_CAPABILITIES.join(","),
    };
    // Only once we have a bootstrap revision — the first connect omits it so the
    // server holds bootstrap-once (no redundant initial frame) and lets the HTTP
    // /api/state bootstrap deliver the first snapshot.
    if (lastCoreRevision >= 0) params.rev = String(lastCoreRevision);
    if (!nativeShell) {
      // This page takes delta replays and re-sends its subscription on open: no broadcast before that.
      if (hasSubscribedTerminals) params.trd = "1";
      // A fresh document has subscribed to nothing yet: have its selected terminal pushed right away.
      else if (!openedOnce) params.trp = "1";
    }
    return params;
  }

  function flushPendingWsMessages(): void {
    const current = ws;
    if (!current || current.readyState !== SOCKET_OPEN) {
      return;
    }
    while (pendingWsMessages.length > 0 && current.readyState === SOCKET_OPEN) {
      current.send(JSON.stringify(pendingWsMessages.shift()));
    }
  }

  /** The server explicitly ended this session (`closeSessionSockets`/idle expiry send 1008). */
  function isExplicitAuthClose(event: RemoteSocketEventMap["close"]): boolean {
    return event.code === 1008;
  }

  /**
   * Maps the server's close reason (see `closeSessionSockets`/`endMobileSession`) onto the allowlist the
   * host is told. Unrecognised text collapses to `unknown` so nothing else crosses the channel.
   */
  function sessionLostReasonFromClose(reason: string | undefined): SessionLostReason {
    const text = reason || "";
    if (/revoked/i.test(text)) return "revoked";
    if (/superseded/i.test(text)) return "superseded";
    if (/expired/i.test(text)) return "expired";
    if (/unauthori[sz]ed/i.test(text)) return "unauthorized";
    if (/temporarily-paused/i.test(text)) return "temporarily-paused";
    return "unknown";
  }

  /** The upgrade was refused for lack of a session; the relay proxy reports it as a close reason. */
  function isUnauthorizedClose(event: RemoteSocketEventMap["close"]): boolean {
    return /unauthori[sz]ed/i.test(event.reason || "");
  }

  function scheduleReconnect(error: RemoteError, code = 0): void {
    if (reconnectTimer) {
      return;
    }
    // A suspended client does not reconnect, and that is the whole point of suspending it: the mobile
    // app puts this page to sleep when it has been in the background past its grace period, and a
    // reconnect loop would keep the relay stream — and the mobile data — alive behind a screen nobody
    // is looking at (production hardening §5 "Session" 6).
    if (suspended) {
      emitConnectionState({ connected: false, reconnecting: false, message: SUSPENDED_MESSAGE, code });
      return;
    }
    reconnectAttempt += 1;
    const delay = Math.min(reconnectMaxDelayMs, reconnectBaseDelayMs * 2 ** Math.min(reconnectAttempt - 1, 5));
    const reconnectAt = Date.now() + delay;
    if (!activeWakeProbe) {
      emitConnectionState({
        connected: false,
        reconnecting: true,
        message: `${error.message} Reconnecting in ${Math.round(delay / 1000)}s...`,
        code,
        attempt: reconnectAttempt,
        reconnectAt,
      });
    }
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = 0;
      connectWebSocket();
    }, delay);
  }

  /** Invoke every listener for one event, isolating each call — a listener
   *  that throws must not stop the remaining listeners for the same event
   *  from running (Set#forEach would otherwise abort mid-iteration). */
  function safeDispatch<T>(handlers: Set<Handler<T>>, payload: T, label: string): void {
    for (const handler of handlers) {
      try {
        handler(payload);
      } catch (err) {
        rlog("warn", `transport listener threw (${label})`, { err: (err as Error)?.message || String(err) });
      }
    }
  }

  function handleWsMessage(event: RemoteSocketEventMap["message"], socketGeneration: number): void {
    let message: { type: string; payload: unknown };
    try {
      message = JSON.parse(event.data as string) as { type: string; payload: unknown };
    } catch (err) {
      // A tunnel/proxy in front of the WS can inject a non-JSON frame (e.g. an
      // HTML error body) — drop it instead of throwing and losing every
      // subsequent frame's listeners on this socket.
      rlog("warn", "WS message ignored: malformed JSON", { err: (err as Error)?.message || String(err) });
      return;
    }
    if (message.type === "state:updated") {
      emitConnectionState({ connected: true, message: "" });
      noteCoreRevision(message.payload);
      safeDispatch(listeners.stateUpdated, message.payload as CoreState, "stateUpdated");
    }
    if (message.type === "terminal:replay") {
      const replay = message.payload as TerminalReplayPayload;
      if (!listeners.terminalReplay.size && replay.sessionId) missedReplays.add(replay.sessionId);
      replayMarks.set(replay.sessionId || "", {
        receivedAt: performance.now(),
        chars: replay.data?.length ?? 0,
        delta: replay.delta === true,
      });
      safeDispatch(
        listeners.terminalReplay,
        { ...(message.payload as TerminalReplayPayload), connectionGeneration: socketGeneration },
        "terminalReplay",
      );
    }
    if (message.type === "terminal:data") {
      safeDispatch(listeners.terminalData, message.payload as TerminalDataPayload, "terminalData");
    }
    if (message.type === "terminal:exit") {
      safeDispatch(listeners.terminalExit, message.payload as TerminalExitPayload, "terminalExit");
    }
    if (message.type === "git:push-progress") {
      safeDispatch(listeners.gitPushProgress, message.payload as GitPushProgressPayload, "gitPushProgress");
    }
    if (message.type === "terminal:removed") {
      const removedId = (message.payload as { sessionId?: string })?.sessionId || "";
      if (removedId) {
        // Forget it from our subscription memory BEFORE notifying listeners, so
        // the resync they trigger isn't suppressed by subscribeTerminals' own
        // idempotence guard (which compares against lastTerminalSubscription).
        lastTerminalSubscription = lastTerminalSubscription.filter((id) => id !== removedId);
        safeDispatch(listeners.terminalRemoved, { sessionId: removedId }, "terminalRemoved");
      }
    }
    if (message.type === NOTIFICATION_TARGET_REMOVED_CHANNEL) {
      const parsed = notificationTargetRemovedSchema.safeParse(message.payload);
      if (parsed.success) {
        safeDispatch(listeners.notificationTargetRemoved, parsed.data, "notificationTargetRemoved");
      } else {
        rlog("warn", "notification:target-removed ignored: malformed payload");
      }
    }
    if (message.type === APPROVAL_RECORDED_CHANNEL) {
      const parsed = approvalRecordedSchema.safeParse(message.payload);
      if (parsed.success) {
        safeDispatch(listeners.approvalRecorded, parsed.data, "approvalRecorded");
      } else {
        rlog("warn", "approval:recorded ignored: malformed payload");
      }
    }
    if (message.type === AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL) {
      const parsed = azureClosedPrCleanupFinishedSchema.safeParse(message.payload);
      if (parsed.success) {
        safeDispatch(listeners.azureClosedPrCleanupFinished, parsed.data, "azureClosedPrCleanupFinished");
      } else {
        rlog("warn", "azure:closed-pr-cleanup:finished ignored: malformed payload");
      }
    }
    if (message.type === CLOSED_PR_CLEANUP_FINISHED_CHANNEL) {
      const parsed = closedPrCleanupFinishedSchema.safeParse(message.payload);
      if (parsed.success) {
        safeDispatch(listeners.closedPrCleanupFinished, parsed.data, "closedPrCleanupFinished");
      } else {
        rlog("warn", "closed-pr-cleanup:finished ignored: malformed payload");
      }
    }
    if (message.type === AUTOMATION_RUN_FINISHED_CHANNEL) {
      const parsed = automationRunFinishedSchema.safeParse(message.payload);
      if (parsed.success) safeDispatch(listeners.automationRunFinished, parsed.data, "automationRunFinished");
    }
    if (message.type === OPERATION_FINISHED_CHANNEL) {
      const parsed = operationFinishedSchema.safeParse(message.payload);
      if (parsed.success) {
        safeDispatch(listeners.operationFinished, parsed.data, "operationFinished");
      } else {
        rlog("warn", "operation:finished ignored: malformed payload");
      }
    }
    if (message.type === REVIEW_GIT_OPERATION_CHANNEL) {
      const parsed = reviewGitOperationEventSchema.safeParse(message.payload);
      if (parsed.success) {
        safeDispatch(listeners.reviewGitOperation, parsed.data, "reviewGitOperation");
      } else {
        rlog("warn", "review-git:operation ignored: malformed payload");
      }
    }
    if (message.type === SSH_FILE_TRANSFER_PROGRESS_CHANNEL) {
      const parsed = sshFileTransferProgressSchema.safeParse(message.payload);
      if (parsed.success) {
        safeDispatch(listeners.sshFileTransferProgress, parsed.data, "sshFileTransferProgress");
      } else {
        rlog("warn", "ssh-file:transfer-progress ignored: malformed payload");
      }
    }
    if (message.type === SSH_FILE_TRANSFER_FINISHED_CHANNEL) {
      const parsed = sshFileTransferFinishedSchema.safeParse(message.payload);
      if (parsed.success) {
        safeDispatch(listeners.sshFileTransferFinished, parsed.data, "sshFileTransferFinished");
      } else {
        rlog("warn", "ssh-file:transfer-finished ignored: malformed payload");
      }
    }
    if (message.type === "ssh:auth-prompt") {
      safeDispatch(listeners.sshAuthPrompt, message.payload as SshAuthRequest, "sshAuthPrompt");
    }
    if (message.type === "ssh:auth-prompt-cancel") {
      safeDispatch(listeners.sshAuthPromptCancel, message.payload as SshAuthPromptCancel, "sshAuthPromptCancel");
    }
    if (message.type === "ssh:host-key-change") {
      safeDispatch(listeners.sshHostKeyChange, message.payload as Record<string, unknown>, "sshHostKeyChange");
    }
    if (message.type === "ssh:state") {
      safeDispatch(listeners.sshState, message.payload as Record<string, unknown>, "sshState");
    }
    if (message.type === "ssh:connection-state") {
      safeDispatch(listeners.sshConnectionState, message.payload as SshConnectionState, "sshConnectionState");
    }
    if (message.type === "ssh:test:state") {
      safeDispatch(listeners.sshTestState, message.payload as SshTestStatePayload, "sshTestState");
    }
    if (message.type === "docker:logs:write") {
      safeDispatch(
        listeners.dockerLogsWrite,
        message.payload as { sessionId: string; data: string },
        "dockerLogsWrite",
      );
    }
    if (message.type === "docker:logs:close") {
      safeDispatch(
        listeners.dockerLogsClose,
        message.payload as { sessionId: string; code: number | null },
        "dockerLogsClose",
      );
    }
    if (message.type === "docker:shell:data") {
      safeDispatch(
        listeners.dockerShellData,
        message.payload as { sessionId: string; data: string },
        "dockerShellData",
      );
    }
    if (message.type === "docker:shell:close") {
      safeDispatch(
        listeners.dockerShellClose,
        message.payload as { sessionId: string; code: number | null },
        "dockerShellClose",
      );
    }
    if (message.type === "resource:invalidate") {
      const payload = (message.payload || {}) as { resource?: string; revision?: string };
      if (payload.resource) {
        safeDispatch(
          listeners.resourceInvalidate,
          { resource: payload.resource!, revision: String(payload.revision || "") },
          "resourceInvalidate",
        );
      }
    }
  }

  function connectWebSocket(): void {
    invalidateTerminalReady("reconnecting");
    connectionGeneration += 1;
    const socketGeneration = connectionGeneration;
    replayMarks.clear();
    socketTiming = {
      startedAt: performance.now(),
      openedAt: 0,
      subscribedAt: 0,
      reconnect: openedOnce,
      reported: false,
    };
    const nextWs = io.openSocket(buildWsParams());
    ws = nextWs;
    const connectTimeout = window.setTimeout(() => {
      if (ws !== nextWs || nextWs.readyState !== SOCKET_CONNECTING) return;
      webSocketConnectTimer = 0;
      consecutiveConnectTimeouts += 1;
      const error = createRemoteIssue({ kind: "ws-error", rawMessage: "WebSocket handshake timed out" });
      // Detach before close: browsers may deliver `close` synchronously or much later, and neither
      // path may schedule another reconnect on top of this timeout's single verdict.
      ws = null;
      try {
        nextWs.close();
      } catch {
        // Already gone.
      }
      if (consecutiveConnectTimeouts >= maxConsecutiveConnectTimeouts) {
        emitConnectionState({
          connected: false,
          reconnecting: false,
          message: error.message,
          code: 0,
          attempt: consecutiveConnectTimeouts,
        });
        return;
      }
      scheduleReconnect(error);
    }, webSocketConnectTimeoutMs);
    webSocketConnectTimer = connectTimeout;

    const clearConnectTimeout = () => {
      window.clearTimeout(connectTimeout);
      if (webSocketConnectTimer === connectTimeout) webSocketConnectTimer = 0;
    };

    let stableTimer = 0;
    const clearStableTimer = () => {
      if (stableTimer) window.clearTimeout(stableTimer);
      stableTimer = 0;
    };
    // The connection proved itself: forgive the backoff and the auth-close count.
    const markHealthy = () => {
      if (ws !== nextWs) return;
      clearStableTimer();
      reconnectAttempt = 0;
      consecutiveAuthCloses = 0;
    };

    nextWs.addEventListener("open", () => {
      if (ws !== nextWs) return;
      clearConnectTimeout();
      cancelWakeProbe();
      const reconnected = openedOnce;
      openedOnce = true;
      socketTiming.openedAt = performance.now();
      // reconnectAttempt is deliberately NOT reset here — see `webSocketStableMs`.
      consecutiveConnectTimeouts = 0;
      clearStableTimer();
      stableTimer = window.setTimeout(markHealthy, webSocketStableMs);
      // An HTTP reply may already have told the host this generation is connected, and the host
      // asked for readiness before the socket could answer. The dedupe would swallow this open as
      // identical, leaving that refusal as the last word; the host must hear the socket is usable.
      if (terminalReadyAwaitingSocket) {
        terminalReadyAwaitingSocket = false;
        lastPostedConnectionState = "";
      }
      emitConnectionState({ connected: true, message: "", reconnected });
      flushPendingWsMessages();
      // Re-send the full terminal subscription so the server rebuilds this
      // socket's filtered routing + replays each session. Only after the
      // visibility owner has subscribed at least once, so a fresh connection
      // stays in legacy mode until the app knows what's visible.
      if (hasSubscribedTerminals && nextWs.readyState === SOCKET_OPEN) {
        sendTerminalSubscribe(nextWs);
      }
      // Re-declare detail-resource interest so the server re-primes invalidations
      // for this fresh socket (interests are per-socket and dropped on close).
      if (hasDeclaredInterest && nextWs.readyState === SOCKET_OPEN) {
        nextWs.send(JSON.stringify({ type: "resource:interest", resources: lastResourceInterest }));
      }
      for (const interest of desiredGitInterests.values()) {
        if (nextWs.readyState !== SOCKET_OPEN) break;
        nextWs.send(JSON.stringify({ type: "git:interest", ...interest }));
      }
      sendForegroundPresence(nextWs);
      // First-connect bootstrap handoff: if we already hold a bootstrap revision,
      // tell the server so it catches us up on any change in the [bootstrap, open]
      // window that the rev-less first WS URL couldn't advertise.
      //
      // Reconnect resync is SINGLE-PATH: the fresh socket's URL already carries
      // `?rev=lastCoreRevision` (buildWsParams, since we've bootstrapped), so the
      // server sends exactly one catch-up core when — and only when — its
      // revision differs from ours (newer state, OR a lower revision after a
      // server restart). We deliberately do NOT also `GET /api/state` here: that
      // would transfer the core a second time over HTTP on a stale reconnect
      // (plan success-criterion: "transferred once, not through both paths").
      // A no-change reconnect therefore transfers zero state bytes.
      maybeSendStateSync();
    });

    nextWs.addEventListener("message", (event) => {
      if (ws !== nextWs) return;
      markHealthy();
      handleWsMessage(event, socketGeneration);
    });

    nextWs.addEventListener("close", (event) => {
      if (ws !== nextWs) return;
      clearConnectTimeout();
      clearStableTimer();
      // A refused session is not a flaky network: the same verdict as an HTTP 401. The explicit
      // server close (1008) is decisive; the "unauthorized" reason is repeatable-by-accident so it
      // takes several in a row, with no healthy connection in between.
      if (isExplicitAuthClose(event)) {
        rlog("warn", "WebSocket closed by the server as a lost session", { code: event.code });
        reportSessionLost(sessionLostReasonFromClose(event.reason));
        return;
      }
      if (isUnauthorizedClose(event)) {
        consecutiveAuthCloses += 1;
        if (consecutiveAuthCloses >= maxConsecutiveAuthCloses) {
          rlog("warn", "WebSocket repeatedly refused as unauthorized; treating the session as lost", {
            closes: consecutiveAuthCloses,
          });
          reportSessionLost("unauthorized");
          return;
        }
      }
      const error = createRemoteIssue({
        kind: "ws-closed",
        rawMessage: event.reason || "",
      });
      scheduleReconnect(error, event.code || 0);
    });

    nextWs.addEventListener("error", () => {
      if (ws !== nextWs) return;
      if (activeWakeProbe) return;
      const error = createRemoteIssue({ kind: "ws-error" });
      emitConnectionState({
        connected: false,
        reconnecting: true,
        message: error.message,
        code: 0,
        attempt: reconnectAttempt + 1,
      });
    });
  }

  /** The mutable connection state, as the extracted fetch and method modules read and write it. */
  const shared: RemoteTransportShared = {
    get ws() {
      return ws;
    },
    get suspended() {
      return suspended;
    },
    get reconnectTimer() {
      return reconnectTimer;
    },
    get selectedProfileId() {
      return selectedProfileId;
    },
    get selectedWorkspaceId() {
      return selectedWorkspaceId;
    },
    get lastTerminalSubscription() {
      return lastTerminalSubscription;
    },
    set lastTerminalSubscription(value) {
      lastTerminalSubscription = value;
    },
    get hasSubscribedTerminals() {
      return hasSubscribedTerminals;
    },
    set hasSubscribedTerminals(value) {
      hasSubscribedTerminals = value;
    },
    get terminalHaveProvider() {
      return terminalHaveProvider;
    },
    set terminalHaveProvider(value) {
      terminalHaveProvider = value;
    },
    get lastResourceInterest() {
      return lastResourceInterest;
    },
    set lastResourceInterest(value) {
      lastResourceInterest = value;
    },
    get hasDeclaredInterest() {
      return hasDeclaredInterest;
    },
    set hasDeclaredInterest(value) {
      hasDeclaredInterest = value;
    },
    get cancelActiveBrowse() {
      return cancelActiveBrowse;
    },
    set cancelActiveBrowse(value) {
      cancelActiveBrowse = value;
    },
  };
  const { fetchJson, browseDirectory, send } = createRemoteFetch({
    io,
    remoteClientId,
    mobileHost,
    listeners,
    STATE_PROTOCOL,
    STATE_CAPABILITIES,
    pendingWsMessages,
    shared,
    emitConnectionState,
    createRemoteIssue,
    safeDispatch,
    postHost,
    reportSessionLost,
  });

  connectWebSocket();

  // --------------------------------------------------------------------
  // Host-driven suspend/resume (production hardening §5 "Session" 6).
  //
  // WHY THE HOST AND NOT `visibilitychange`. A WebView inside a backgrounded Android app is not a
  // hidden tab: the app is still running, the page is still live, and Android does not reliably
  // suspend a WebView's JavaScript or its sockets — so a terminal that is streaming output keeps
  // streaming it, over the relay, on the user's mobile data, behind a screen that is off. Only the
  // HOST knows the app went to the background and how long ago, and only the host knows its own grace
  // period, so the host is what decides.
  //
  // WHAT SUSPEND IS AND IS NOT. It closes the socket and stops reconnecting; it does NOT reload,
  // navigate, or clear anything. The page keeps its DOM and its stores, which is what lets a return
  // after a two-minute background be a reconnect rather than a fresh session — and what keeps the
  // half-typed command in the input bar. If the SESSION itself has expired in the meantime, `resume`
  // fails the ordinary way and the host re-bootstraps.
  //
  // The bridge is a small object on `window` because that is the surface a WebView host can call
  // (`runJavaScript`). It exposes exactly two verbs and one read; nothing here can send terminal
  // input, request a credential, or reach anything the page could not already reach.
  const SUSPENDED_MESSAGE = nativeShell
    ? "The connection to the other computer is paused."
    : "Paused while the app is in the background.";
  /**
   * Two banners, because there are two readers and only one of them has a host behind them.
   *
   * On a phone the native app is watching (see `reportSessionLost`) and a new session is already on
   * its way, so the only useful thing to say is "wait". In a plain browser tab nothing is coming: the
   * person reading it IS the recovery mechanism, and telling them the app will handle it would be a
   * promise nobody kept.
   */
  const SESSION_LOST_HOSTED_MESSAGE = "Session ended. Reopening from the app…";
  const SESSION_LOST_MESSAGE = nativeShell
    ? "The session on the other computer ended."
    : "Session ended. Reload this page to start a new one.";
  let suspended = false;
  /**
   * Latched the first time the server answers 401, cleared by a resume.
   *
   * WHAT THIS STOPS. A page whose session cookie is gone keeps polling: `/api/state` on every resume
   * probe, `/api/attention/sync` on every attention change, and a WebSocket that reconnects on a
   * backoff. Every one of those is a 401, and on a phone every one of them also reaches the host as
   * an HTTP error it has to decide about. That storm is what turned one lost cookie into a minute of
   * a dead terminal: the host tore down the very re-bootstrap that was in flight, over and over,
   * because the OLD page was still shouting at it. A session that is gone is gone until something
   * mints a new one, so the correct amount of further traffic is none.
   */
  let sessionLost = false;

  function cancelWakeProbe(): void {
    wakeProbeEpoch += 1;
    activeWakeProbe?.controller?.abort();
    activeWakeProbe = null;
  }

  function isCurrentWakeProbe(epoch: number): boolean {
    return !suspended && activeWakeProbe?.epoch === epoch;
  }

  function isRetryableWakeError(error: unknown): error is RemoteError {
    const issue = error as Partial<RemoteError>;
    if (!issue?.isRemoteTransport) return false;
    if (/origin has been unregistered from argo tunnel/i.test(issue.rawMessage || "")) return false;
    if (issue.kind === "network") return true;
    return Boolean(issue.statusCode && issue.statusCode >= 500 && issue.statusCode < 600 && issue.statusCode !== 530);
  }

  function emitWakeProbeFailure(error: RemoteError): void {
    emitConnectionState({
      connected: false,
      message: error.message,
      hint: error.hint,
      code: error.statusCode,
    });
  }

  function startWakeProbe(socketToCloseOnFailure?: RemoteSocket): void {
    if (activeWakeProbe || suspended || sessionLost) return;
    const epoch = ++wakeProbeEpoch;
    activeWakeProbe = { epoch, controller: null };
    void (async () => {
      let finalError: RemoteError | null = null;
      for (let attempt = 0; attempt < WAKE_PROBE_ATTEMPTS; attempt += 1) {
        if (!isCurrentWakeProbe(epoch)) return;
        const controller = new AbortController();
        activeWakeProbe.controller = controller;
        const timeout = window.setTimeout(() => controller.abort(), WAKE_PROBE_TIMEOUT_MS);
        try {
          const payload = await fetchJson("/api/state", undefined, {
            signal: controller.signal,
            emitConnectionState: false,
          });
          if (!isCurrentWakeProbe(epoch)) return;
          noteCoreRevision(payload);
          emitConnectionState({ connected: true, message: "" });
          safeDispatch(listeners.stateUpdated, payload as CoreState, "stateUpdated");
          return;
        } catch (error) {
          if (!isCurrentWakeProbe(epoch)) return;
          finalError = (error as Partial<RemoteError>)?.isRemoteTransport
            ? (error as RemoteError)
            : createRemoteIssue({
                kind: controller.signal.aborted ? "network" : "request-failed",
                rawMessage: (error as { message?: string })?.message || "",
                recoverable: controller.signal.aborted,
              });
          if (sessionLost || !isRetryableWakeError(finalError) || attempt === WAKE_PROBE_ATTEMPTS - 1) break;
          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, WAKE_PROBE_RETRY_DELAYS_MS[attempt] ?? 0);
          });
        } finally {
          window.clearTimeout(timeout);
          if (activeWakeProbe?.epoch === epoch && activeWakeProbe.controller === controller) {
            activeWakeProbe.controller = null;
          }
        }
      }
      if (!isCurrentWakeProbe(epoch) || !finalError || sessionLost) return;
      emitWakeProbeFailure(finalError);
      if (socketToCloseOnFailure && ws === socketToCloseOnFailure) {
        try {
          socketToCloseOnFailure.close();
        } catch {
          // Already gone.
        }
      }
    })()
      .catch((error) => {
        rlog("warn", "Wake probe failed unexpectedly", { error: (error as Error)?.message || String(error) });
      })
      .finally(() => {
        if (activeWakeProbe?.epoch === epoch) activeWakeProbe = null;
      });
  }

  // PRESENCE. The server's idle deadline moves only for typing, resizing and subscribing, so a phone
  // that is merely WATCHING a terminal looked idle and was logged out after the idle window (2026-10-05).
  // While the page is visible, not suspended and holding an open socket, the host app is in the
  // foreground and a person can see the screen: that is the activity. Sent only inside a native host
  // (a browser tab has no such deadline) and never while suspended, so a backgrounded phone still idles
  // out. The server's absolute deadline is untouched by it.
  const PRESENCE_INTERVAL_MS = 60_000;
  function sendForegroundPresence(current: RemoteSocket): void {
    if (!mobileHost || suspended || sessionLost || current !== ws || current.readyState !== SOCKET_OPEN) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    try {
      current.send(JSON.stringify({ type: "client:presence" }));
    } catch {
      // A socket that cannot send is closing; the reconnect path owns that.
    }
  }
  if (mobileHost && typeof window !== "undefined") {
    window.setInterval(() => {
      const current = ws;
      if (current) sendForegroundPresence(current);
    }, PRESENCE_INTERVAL_MS);
  }

  function suspendTransport(): void {
    if (suspended) return;
    suspended = true;
    cancelWakeProbe();
    if (webSocketConnectTimer) {
      window.clearTimeout(webSocketConnectTimer);
      webSocketConnectTimer = 0;
    }
    consecutiveConnectTimeouts = 0;
    if (reconnectTimer) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = 0;
    }
    const current = ws;
    ws = null;
    if (current) {
      try {
        // 1000: this is a deliberate, clean close. The server treats it as a viewer going away, which
        // is exactly what it is.
        current.close(1000, "suspended");
      } catch {
        // Already closing.
      }
    }
    emitConnectionState({ connected: false, reconnecting: false, message: SUSPENDED_MESSAGE });
  }

  function resumeTransport(): void {
    if (!suspended) return;
    suspended = false;
    // Forget what was last told to the host. The suspend posted `connected:false`, and a reconnect that
    // lands on the same payload (or a reply that raced the suspend with `connected:true`) would be
    // swallowed by the dedupe, so the host never saw the reconnect it is waiting for and declared the
    // resume stalled (2026-10-05).
    lastPostedConnectionState = "";
    // A resume follows either a background teardown or a fresh bootstrap; both are a new verdict on
    // whether this page has a session, so the latch must not survive one.
    sessionLost = false;
    reconnectAttempt = 0;
    consecutiveAuthCloses = 0;
    consecutiveConnectTimeouts = 0;
    // The fresh socket's URL carries `?rev=` (see `buildWsParams`), so the server sends ONE catch-up
    // core if state moved while we were away, and the re-sent `terminal:subscribe` produces the
    // desktop's own BOUNDED replay per session — not the whole history. That bound is what keeps a
    // reconnect from undoing the data saving the suspend achieved.
    connectWebSocket();
    // AND ONE BOUNDED PROBE, BECAUSE A SOCKET CANNOT REPORT ITS OWN REFUSAL. A resume happens after an
    // arbitrary time away, so the session it is reattaching to may be gone — the desktop's idle
    // deadline, the relay's viewer TTL, a desktop that restarted. A rejected WebSocket UPGRADE
    // reaches the page as a close event and nothing else: no status, no body, indistinguishable from
    // a flaky network, and therefore answered with a reconnect backoff that retries forever. The
    // host, which is the only party that can mint a new session, is never told, and the user holds a
    // phone that says "reconnecting" until they kill the screen.
    //
    // An HTTP request has a status. This one turns the same dead session into a 401, which
    // `fetchJson` already routes to `reportSessionLost` — so the ambiguous case becomes the handled
    // one. It re-syncs the state it fetches too, the way `probeAfterResume` does for a live socket,
    // which is not a side benefit: a page returning from the background needs it either way.
    //
    // IT CLAIMS THE PROBE WINDOW. A foreground fires `visibilitychange`, `pageshow` and `focus` within
    // milliseconds of the host's `resume()`, and `probeAfterResume` answers those with this same
    // recovery — so without claiming the throttle window here, every resume started the same recovery
    // twice. A healthy wake still makes one request; transient failures get the bounded retries in
    // `startWakeProbe`.
    lastProbeAt = Date.now();
    startWakeProbe();
  }

  /**
   * The session is over: stop talking, and tell the native host so it can mint a new one.
   *
   * The host is told through the `StridetermHost` JavaScript channel the WebView installs. It is
   * absent in a plain browser, which is the whole reason this is a best-effort `postMessage` behind a
   * type check rather than a required dependency: a browser tab has a person in front of it who can
   * re-open the link, and the banner the suspend emits is that person's signal.
   *
   * Suspending rather than merely flagging is the point — see `sessionLost`. It also means the host's
   * next `resume()` is what un-latches this, so a re-bootstrap that lands on the SAME document
   * recovers without a reload.
   */
  function reportSessionLost(reason: SessionLostReason = "unknown"): void {
    if (sessionLost) return;
    sessionLost = true;
    cancelActiveBrowse?.();
    suspendTransport();
    const host = readHost();
    let hosted = false;
    try {
      if (typeof host?.postMessage === "function") {
        // `reason` is an allowlisted token, never the server's own text: the phone must tell an idle
        // expiry (a new ticket fixes it, WebView storage stays) from a revocation (final, wipe) without
        // this page leaking anything else across the channel. An extra field only: older hosts ignore it.
        host.postMessage(JSON.stringify({ type: "session-lost", reason }));
        hosted = true;
      }
    } catch {
      // A host channel that refuses the message changes nothing about the transport, which is already
      // quiet — but it does change the banner: nobody heard, so nobody is reopening anything.
    }
    emitConnectionState({
      connected: false,
      reconnecting: false,
      message:
        reason === "temporarily-paused"
          ? nativeShell
            ? "Access to the other computer is temporarily paused."
            : "Remote UI access is temporarily paused on the desktop."
          : hosted
            ? SESSION_LOST_HOSTED_MESSAGE
            : SESSION_LOST_MESSAGE,
    });
  }

  if (!nativeShell && typeof window !== "undefined") {
    (window as unknown as Record<string, unknown>).__stridetermRemote = {
      requestTerminalReady: (request: RemoteTerminalReadyRequest) => {
        if (!isTerminalReadyRequest(request)) return;
        const prior = pendingTerminalReady.get(request.requestId);
        if (prior) {
          forgetTerminalReady(request.requestId);
          postTerminalReady({ ...prior, ready: false, viewKind: "empty-state", reason: "superseded" });
        }
        const refusal = terminalReadyRefusal(request);
        if (refusal) {
          if (refusal === "socket-connecting") terminalReadyAwaitingSocket = true;
          postTerminalReady({ ...request, ready: false, viewKind: "empty-state", reason: refusal });
          return;
        }
        if (pendingTerminalReady.size >= 8 && !pendingTerminalReady.has(request.requestId)) {
          const oldest = pendingTerminalReady.values().next().value as RemoteTerminalReadyRequest | undefined;
          if (oldest) {
            forgetTerminalReady(oldest.requestId);
            postTerminalReady({ ...oldest, ready: false, viewKind: "empty-state", reason: "superseded" });
          }
        }
        pendingTerminalReady.set(request.requestId, request);
        terminalReadyDispatchAttempts.set(request.requestId, 0);
        dispatchTerminalReadyRequest(request);
      },
      selectTarget: async (profileId: string, workspaceId: string | null, requestId: number, panelId?: string) => {
        const generation = ++targetSelectionGeneration;
        const previousSelection = activeTargetSelection;
        const controller = new AbortController();
        const selection = { requestId, controller };
        activeTargetSelection = selection;
        previousSelection?.controller.abort();
        const isCurrent = () => generation === targetSelectionGeneration && !controller.signal.aborted;
        let failurePhase: "profile-activation" | "workspace-activation" | "panel-selection" = "profile-activation";
        try {
          let payload: unknown;
          const workspaceAlreadyLoaded = Boolean(
            panelId &&
            workspaceId &&
            selectedProfileId === profileId &&
            selectedWorkspaceId === workspaceId &&
            selectedWorkspaceSnapshotId === workspaceId &&
            selectedRemoteTarget?.profileId === profileId &&
            selectedRemoteTarget.workspaceId === workspaceId,
          );
          const combinedTargetActivation = Boolean(workspaceId && profileId !== selectedProfileId);
          if (!workspaceAlreadyLoaded && combinedTargetActivation) {
            if (!isCurrent()) return;
            failurePhase = "profile-activation";
            payload = await fetchJson(
              "/api/remote-client/target/activate",
              { profileId, workspaceId },
              { signal: controller.signal },
            );
            if (!isCurrent()) return;
          } else if (!workspaceAlreadyLoaded && (!workspaceId || profileId !== selectedProfileId)) {
            if (!isCurrent()) return;
            failurePhase = "profile-activation";
            payload = await fetchJson(
              "/api/remote-client/profile/activate",
              { profileId },
              { signal: controller.signal },
            );
            if (!isCurrent()) return;
          }
          if (!workspaceAlreadyLoaded && workspaceId && !combinedTargetActivation) {
            if (!isCurrent()) return;
            failurePhase = "workspace-activation";
            payload = await fetchJson(
              "/api/remote-client/workspace/activate",
              { workspaceId },
              { signal: controller.signal },
            );
            if (!isCurrent()) return;
          }
          if (payload !== undefined) noteCoreRevision(payload);
          if (!isCurrent()) return;
          if (panelId) {
            failurePhase = "panel-selection";
            if (!workspaceId) throw new Error("A panel selection requires a workspace");
            await new Promise<void>((resolve, reject) => {
              let settled = false;
              const detail: RemotePanelSelectionDetail = {
                profileId,
                workspaceId,
                panelId,
                handled: false,
                signal: controller.signal,
                resolve: (state) => {
                  if (!isCurrent()) {
                    finish(() => reject(new Error("Panel selection was superseded")));
                    return;
                  }
                  finish(() => {
                    if (state !== undefined) noteCoreRevision(state);
                    resolve();
                  });
                },
                reject: (reason) => finish(() => reject(reason)),
              };
              let readyTimeout = 0;
              const onReady = () => requestSelection();
              const finish = (complete: () => void) => {
                if (settled) return;
                settled = true;
                window.clearTimeout(readyTimeout);
                window.removeEventListener(REMOTE_PANEL_SELECTION_READY_EVENT, onReady);
                controller.signal.removeEventListener("abort", onAbort);
                complete();
              };
              const onAbort = () => finish(() => reject(new Error("Panel selection was superseded")));
              const failIfStillUnhandled = () => {
                if (!detail.handled) finish(() => reject(new Error("Renderer panel selection is not ready")));
              };
              const requestSelection = () => {
                if (settled) return;
                if (!isCurrent()) {
                  onAbort();
                  return;
                }
                if (payload !== undefined) safeDispatch(listeners.stateUpdated, payload as CoreState, "stateUpdated");
                window.dispatchEvent(
                  new CustomEvent<RemotePanelSelectionDetail>(REMOTE_PANEL_SELECTION_EVENT, { detail }),
                );
                if (detail.handled) {
                  window.clearTimeout(readyTimeout);
                  return;
                }
                window.addEventListener(REMOTE_PANEL_SELECTION_READY_EVENT, onReady, { once: true });
              };
              controller.signal.addEventListener("abort", onAbort, { once: true });
              readyTimeout = window.setTimeout(failIfStillUnhandled, REMOTE_PANEL_SELECTION_READY_TIMEOUT_MS);
              requestSelection();
            });
          } else {
            if (!isCurrent()) return;
            if (payload !== undefined) safeDispatch(listeners.stateUpdated, payload as CoreState, "stateUpdated");
          }
          if (!isCurrent()) return;
          postHost({
            type: "selection-result",
            requestId,
            ok: true,
            ...(panelId ? { profileId, workspaceId, panelId } : {}),
          });
        } catch {
          if (isCurrent()) postHost({ type: "selection-result", requestId, ok: false, failurePhase });
        } finally {
          if (activeTargetSelection === selection) activeTargetSelection = null;
        }
      },
      cancelTargetSelection: (requestId: number) => {
        const selection = activeTargetSelection;
        if (!selection || selection.requestId !== requestId) return false;
        targetSelectionGeneration += 1;
        activeTargetSelection = null;
        selection.controller.abort();
        return true;
      },
      setHostVisible: (visible: unknown) => {
        if (!mobileHost || typeof mobileHost.postMessage !== "function" || typeof visible !== "boolean") return false;
        const detail: { visible: boolean; handled: boolean } = { visible, handled: false };
        window.dispatchEvent(new CustomEvent("strideterm:host-visibility", { detail }));
        return detail.handled;
      },
      enableDashboardBack: (challenge: unknown) => {
        if (
          typeof mobileHost?.postMessage !== "function" ||
          typeof challenge !== "string" ||
          !/^[\w-]{22}$/.test(challenge)
        )
          return false;
        dashboardBackChallenge = challenge;
        postDashboardBackState();
        return true;
      },
      dismissDashboard: (challenge: unknown) => {
        if (!dashboardBackChallenge || challenge !== dashboardBackChallenge || !dashboardOpen || !dashboardBackHandler)
          return false;
        dashboardBackHandler();
        return true;
      },
      suspend: suspendTransport,
      resume: resumeTransport,
      /** Whether the transport is currently asleep. Read by the host to decide resume vs. re-bootstrap. */
      isSuspended: () => suspended,
      /**
       * Whether this page has already been told its session is gone.
       *
       * READ IT BEFORE `resume()`, NOT AFTER. Together with `isSuspended()` this is how the host
       * picks between the two ways of waking a backgrounded page: a page that is merely suspended
       * takes a `resume()`, a page whose session is gone needs a fresh ticket and a re-bootstrap,
       * because there is nothing on the server left for a resume to reattach to. `resume()` clears
       * this flag by design (it is a new verdict on a new session), so asking afterwards always
       * answers `false` and would send every lost session down the resume path.
       */
      isSessionLost: () => sessionLost,
    };
    // `onPageFinished` can precede this assignment (the one-time mobile bootstrap exchanges its
    // ticket before mounting). Tell the native host when this document's callable bridge actually
    // exists; it scopes the signal to its current navigation before selecting.
    postHost({ type: "bridge-ready", terminalReadyProtocol: 1, dashboardBack: true });
  }

  // --------------------------------------------------------------------
  // Resume-from-background handling.
  //
  // Mobile Safari and Chrome aggressively suspend JS in backgrounded tabs.
  // While suspended:
  //  - WebSocket pings/pongs don't process. The server's heartbeat fires
  //    at MAX_MISSED_PONGS and terminates the socket; the close event
  //    queues but the renderer is frozen and can't run scheduleReconnect.
  //  - The kernel may drop the underlying TCP connection silently — when
  //    the tab thaws, ws.readyState is still OPEN but no traffic flows.
  //
  // Without active recovery the UI appears frozen on return: no terminal
  // output arrives, the cached payload is stale, sends queue forever.
  //
  // We listen to both visibilitychange→visible and pageshow (the latter
  // fires after bfcache restore where the page literally was suspended).
  // The probe is: if the socket isn't OPEN, trigger a reconnect; if it
  // is OPEN, do a /api/state round-trip to verify the connection is
  // genuinely alive AND to flush whatever state we missed while away.
  // If the probe fails, close the socket so the existing close→reconnect
  // path kicks in.
  // --------------------------------------------------------------------
  // visibilitychange, pageshow, and focus can all fire within ~50 ms of
  // each other when a backgrounded tab regains focus. Without throttling
  // that's 3 simultaneous /api/state requests on every tab-switch —
  // wasteful on mobile data and creates a small thundering-herd on the
  // notify server. 2 s window dedupes them without delaying a genuine
  // resume probe perceptibly.
  const PROBE_THROTTLE_MS = 2_000;
  // A transport that was just created is not resuming anything: its socket and its bootstrap
  // `/api/state` are both brand new. Claiming the window at construction keeps a `focus` that the
  // page load itself fires from sending a second `/api/state` right behind the bootstrap one.
  let lastProbeAt = Date.now();
  function probeAfterResume(): void {
    if (typeof document === "undefined") return;
    if (document.visibilityState !== "visible") return;
    // A suspended transport stays suspended until the HOST resumes it. A WebView can become
    // "visible" for reasons that have nothing to do with the app being in the foreground, and a probe
    // that reconnected on one of those would defeat the suspend.
    if (suspended) return;
    const now = Date.now();
    if (now - lastProbeAt < PROBE_THROTTLE_MS) return;
    lastProbeAt = now;
    const current = ws;
    if (!current) {
      // No socket at all — shouldn't happen post-construction, but be safe.
      connectWebSocket();
      return;
    }
    if (current.readyState === SOCKET_CLOSED || current.readyState === SOCKET_CLOSING) {
      // Browser delivered the close event but the reconnect timer may
      // have been suspended along with the renderer. Kick one off if
      // there isn't already a pending reconnect.
      if (!reconnectTimer) {
        const error = createRemoteIssue({ kind: "ws-closed", rawMessage: "Resumed from suspended tab" });
        scheduleReconnect(error);
      }
      return;
    }
    if (current.readyState !== SOCKET_OPEN) {
      // CONNECTING — the existing open/close handlers will resolve it.
      return;
    }
    // Technically OPEN but might be a zombie. Verify via /api/state and
    // re-sync the payload. Close the socket only after bounded recovery fails.
    startWakeProbe(current);
  }

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", probeAfterResume);
  }
  if (typeof window !== "undefined") {
    // pageshow fires on bfcache restore — visibilitychange may NOT fire in
    // that path on some browsers, so we listen to both. Only a RESTORE
    // (`persisted`): every ordinary page load also fires pageshow, right after
    // the load event, and probing then sent every mobile page load a second
    // /api/state ~200 ms after the bootstrap one.
    window.addEventListener("pageshow", (event) => {
      if ((event as PageTransitionEvent).persisted) probeAfterResume();
    });
    // focus event covers desktop alt-tab back to a stale tab.
    window.addEventListener("focus", probeAfterResume);
  }

  const transport = createRemoteMethods({
    nativeShell,
    listeners,
    mobileHost,
    io,
    shared,
    desiredGitInterests,
    emitConnectionState,
    createRemoteIssue,
    sendTerminalSubscribe,
    noteTerminalReplayParsed,
    noteCoreRevision,
    scheduleReconnect,
    connectWebSocket,
    suspendTransport,
    fetchJson,
    browseDirectory,
    send,
  });
  if (typeof mobileHost?.postMessage === "function") {
    transport.reportDashboardOpen = (open) => {
      if (open === dashboardOpen) return;
      dashboardOpen = open;
      postDashboardBackState();
    };
    transport.setDashboardBackHandler = (handler) => {
      dashboardBackHandler = handler;
    };
  }
  return transport;
}

export function createPeerTransport(bridge: PeerBridge): Transport {
  return createRemoteTransport(createPeerRemoteIo(bridge), { nativeShell: true });
}

/** What a window attached to another desktop gets from the preload; the main process picks the host from the window. */
type PeerPreload = Pick<
  StridetermAPI,
  "peerHttp" | "peerWsOpen" | "peerWsSend" | "peerWsClose" | "onPeerWsState" | "onPeerWsMessage"
>;

export function createPeerBridge(backend: { clientId: string }, preload: PeerPreload): PeerBridge {
  return {
    clientId: backend.clientId,
    http: (request) => preload.peerHttp(request),
    wsOpen: (query) => preload.peerWsOpen(query),
    wsSend: (data) => preload.peerWsSend(data),
    wsClose: (code, reason) => preload.peerWsClose(code, reason),
    onWsState: (handler) => preload.onPeerWsState(handler),
    onWsMessage: (handler) => preload.onPeerWsMessage(handler),
  };
}

export function createTransport(backend: WindowBackend = { kind: "local" }): Transport {
  if (backend.kind === "peer") {
    if (!window.strideterm) throw new Error("This window cannot reach another computer without the desktop app.");
    return createPeerTransport(createPeerBridge(backend, window.strideterm));
  }

  if (window.strideterm) {
    return bindElectronTransport();
  }

  return createRemoteTransport();
}
