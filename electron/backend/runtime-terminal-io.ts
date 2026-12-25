import { TerminalReplayStore } from "./terminal-replay-buffer.js";
import { APP_CONFIG } from "../../config/app-config.js";
import { TerminalFocusArbiter, focusReportOf } from "./terminal-focus.js";
import { parseRemoteViewerId } from "./viewer-id.js";
import { filterTerminalInputText, ATTENTION_MIN_DISPLAY_MS } from "./runtime-utils.js";
import { classifyCommand } from "./notifications/command-classifier.js";
import { hasMeaningfulUserInput, isTerminalReply } from "../shared/terminal-input.js";
import { recordInteraction as adaptiveRecordInteraction } from "./notifications/adaptive.js";
import { parseSessionId } from "./default-state.js";
import type { createAgentLivePrompts } from "./agent-live-prompt.js";
import type { createRuntimeAttentionManager } from "./runtime-attention.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";
import type { SshConnectionState } from "../shared/types/ssh.js";
import type { AppState } from "../shared/types/state.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeTerminalIoLate {
  readonly sessions: Untyped;
  readonly attentionContext: {
    visibleSessionIds: Set<string>;
    recentlyVisibleUntil: Map<string, number>;
    visibleByViewer: Map<string, Set<string>>;
    focusedByViewer: Map<string, Set<string>>;
  };
  readonly agentLivePrompts: ReturnType<typeof createAgentLivePrompts>;
  readonly resetSessionSignal: (sessionId: string) => void;
  readonly sessionSignals: ReturnType<typeof createRuntimeAttentionManager>["sessionSignals"];
  readonly taskRunner: AgentTaskRunner;
  readonly projectAlerts: ReturnType<typeof createRuntimeAttentionManager>["projectAlerts"];
  readonly clearProjectAlerts: (projectId: string, panelId?: string | null) => void;
}

export interface RuntimeTerminalIoCtx {
  late: RuntimeTerminalIoLate;
  stampWorkspaceWorkedByTyping: (workspaceId: string) => void;
  resolveWorkOriginWorkspaceId: (sessionId: string, claimedWorkspaceId?: string) => string;
  broadcastState: () => void;
  getState: () => AppState;
}

export function createRuntimeTerminalIo(ctx: RuntimeTerminalIoCtx) {
  const { late, stampWorkspaceWorkedByTyping, resolveWorkOriginWorkspaceId, broadcastState, getState } = ctx;
  const terminalReplay = new TerminalReplayStore(APP_CONFIG.session.replayMaxChars || 0);
  const terminalFocus = new TerminalFocusArbiter((sessionId) => terminalReplay.isFocusReportingEnabled(sessionId));
  // All viewers parse the same live queries. Prefer the visible renderer that
  // set this PTY's dimensions, then a focused one. A restarted PTY gets a new
  // session object, and disconnected viewers no longer own a visible pane.
  const lastResizeViewer = new WeakMap<object, string>();
  // Visibility belongs to a viewer, but two sockets can share that viewer
  // during reconnect. Once a connection answers a live frame, only that
  // connection may send the rest of its replies, even if visibility changes.
  type ReplyOwner = { viewer: string; source?: string };
  type ReplyFrames = { first: number; latest: number; owners: Map<number, ReplyOwner> };
  const maxReplyFrames = 128;
  const replyFrames = new WeakMap<object, ReplyFrames>();
  // HTTP attention updates may lag WS subscriptions. A viewer can answer
  // while any of its sockets is still receiving this session's output.
  type ReceivesTerminal = (sessionId: string, seq?: number) => boolean;
  const replySubscriptions = new Map<string, Set<ReceivesTerminal>>();
  function registerTerminalReplySource(viewer: string, receives: ReceivesTerminal): () => void {
    const sources = replySubscriptions.get(viewer) ?? new Set<ReceivesTerminal>();
    sources.add(receives);
    replySubscriptions.set(viewer, sources);
    return () => {
      sources.delete(receives);
      if (!sources.size) replySubscriptions.delete(viewer);
    };
  }
  function receivesTerminal(viewer: string, sessionId: string, seq?: number): boolean {
    const sources = replySubscriptions.get(viewer);
    if (!sources) return !parseRemoteViewerId(viewer);
    for (const receives of sources) if (receives(sessionId, seq)) return true;
    return false;
  }
  function preferredReplyViewer(sessionId: string, seq?: number): string | undefined {
    const session = late.sessions.sessions.get(sessionId);
    const sizedBy = session && lastResizeViewer.get(session);
    if (
      sizedBy &&
      late.attentionContext.visibleByViewer.get(sizedBy)?.has(sessionId) &&
      receivesTerminal(sizedBy, sessionId, seq)
    )
      return sizedBy;
    for (const viewers of [late.attentionContext.focusedByViewer, late.attentionContext.visibleByViewer]) {
      for (const [viewer, ids] of viewers) {
        if (viewer !== "__default__" && ids.has(sessionId) && receivesTerminal(viewer, sessionId, seq)) return viewer;
      }
    }
    return undefined;
  }
  type TerminalReply = { source: string; seq?: number; replayThrough?: number };
  function acceptTerminalReply(sessionId: string, viewer: string, reply?: TerminalReply): boolean {
    const session = late.sessions.sessions.get(sessionId);
    const frames = session && replyFrames.get(session);
    if (!frames) {
      const preferred = preferredReplyViewer(sessionId);
      return reply?.seq === undefined && reply?.replayThrough === undefined && (!preferred || preferred === viewer);
    }
    // Older clients omit the parser sequence. Plain text cannot trigger
    // replies, so use the last possible query even after more text or styling.
    const seq = reply?.seq ?? terminalReplay.lastQuerySeq(sessionId);
    if (reply?.replayThrough !== undefined && seq <= reply.replayThrough) return false;
    if (!Number.isSafeInteger(seq) || seq < frames.first || seq > frames.latest) return false;
    let owner = frames.owners.get(seq);
    if (!owner) {
      // Retain only frames that elicited replies. Retired sequences cannot
      // become eligible again when a slow client finally catches up.
      if (frames.owners.size >= maxReplyFrames) {
        const oldest = Math.min(...frames.owners.keys());
        if (seq < oldest) return false;
        frames.owners.delete(oldest);
        frames.first = oldest + 1;
      }
      // Pin the preferred viewer even if a different viewer answered first.
      // Otherwise a focus change between replies could reject both of them.
      owner = { viewer: preferredReplyViewer(sessionId, seq) ?? viewer };
      frames.owners.set(seq, owner);
    }
    if (owner.viewer !== viewer) return false;
    const source = reply?.source ?? viewer;
    owner.source ??= source;
    return owner.source === source;
  }
  /** Record a chunk and return the sequence number assigned to it. */
  function appendTerminalReplay(sessionId: string, data: string): number {
    const reportedFocus = terminalReplay.isFocusReportingEnabled(sessionId);
    const seq = terminalReplay.append(sessionId, data);
    if (!reportedFocus && terminalReplay.isFocusReportingEnabled(sessionId)) terminalFocus.forgetTold(sessionId);
    return seq;
  }
  /**
   * Clear replay output but keep the per-session sequence counter. Used on an
   * intentional restart so the next process generation continues the counter
   * (an old client throughSeq can't shadow fresh output as a duplicate).
   */
  function clearTerminalReplay(sessionId: string): void {
    terminalReplay.clear(sessionId);
    terminalFocus.forgetSession(sessionId);
  }
  /** Drop replay and its sequence counter entirely (session/panel destroy). */
  function destroyTerminalReplay(sessionId: string): void {
    terminalReplay.delete(sessionId);
    terminalFocus.forgetSession(sessionId);
  }
  function clearWorkspaceTerminalReplay(workspaceId: string): void {
    terminalReplay.deleteWorkspace(workspaceId);
    terminalFocus.forgetSessionsWithPrefix(`${workspaceId}:`);
  }
  /**
   * Let a viewer's focus report (ESC[I / ESC[O) decide what the app hears.
   * Returns false for anything that is not a focus report.
   */
  function consumeFocusReport(sessionId: string, data: string, viewerId: string | undefined): boolean {
    const focused = focusReportOf(data);
    if (focused === null) return false;
    const due = terminalFocus.report(sessionId, viewerId || "", focused);
    if (due) late.sessions.writeToSession(sessionId, due);
    return true;
  }
  /** A viewer is gone: it no longer keeps any terminal focused. */
  function dropViewerFocus(viewerKey: string): void {
    for (const { sessionId, data } of terminalFocus.dropViewer(viewerKey))
      late.sessions.writeToSession(sessionId, data);
  }
  /**
   * After the app is told focus came back, before the click. Apps ignore the
   * click that only brings their terminal back into focus — Claude Code
   * deliberately, and in practice for ~300 ms after the focus-in.
   */
  const POINTER_AFTER_FOCUS_IN_MS = 500;
  /**
   * After the pointer arrives, before the press. An app that highlights what
   * is under the pointer clicks what it has already drawn as hovered; Claude
   * Code pressed the previous control when both came in one read.
   */
  const POINTER_ARRIVAL_SETTLE_MS = 100;
  /**
   * A click from a viewer that cannot deliver a real pointer (a tap). The
   * viewer encodes the reports — `arrival` (motion, empty when the app does not
   * track motion) and `click` (press + release) — and they reach the app as a
   * person's would: in a terminal it knows is focused, the pointer there first.
   */
  function clickSession(
    sessionId: string,
    click: string,
    arrival: string,
    viewerId: string | undefined,
    originWorkspaceId: string | undefined,
  ): void {
    prepareTerminalInput(sessionId, click, viewerId, originWorkspaceId);
    const steps: Array<{ data: string; pauseAfterMs?: number }> = [];
    const focusIn = terminalFocus.report(sessionId, viewerId || "", true);
    if (focusIn) steps.push({ data: focusIn, pauseAfterMs: POINTER_AFTER_FOCUS_IN_MS });
    if (arrival) steps.push({ data: arrival, pauseAfterMs: POINTER_ARRIVAL_SETTLE_MS });
    steps.push({ data: click });
    late.sessions.writeSequenceToSession(sessionId, steps);
  }
  /**
   * Phase 2 § 3.2.4. Accumulate typed characters and, on Enter, classify
   * the completed command.  Simple heuristic — handles printable keystrokes
   * and basic backspace; ignores arrow keys / escape sequences (they don't
   * change the command text for classification purposes).
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function updateCommandClassFromInput(signal: any, data: any) {
    if (!signal || !data) return;
    const filtered = filterTerminalInputText(String(data), signal.inputFilterState);
    for (const ch of filtered) {
      if (ch === "\r" || ch === "\n") {
        const cmd = signal.inputBuffer.trim();
        signal.inputBuffer = "";
        if (cmd) {
          const cls = classifyCommand(cmd);
          signal.commandClass = cls;
          signal.currentCommand = cmd.slice(0, 120);
          log.debug("command classified", { sessionId: signal.sessionId, cls, cmd: signal.currentCommand });
        }
      } else if (ch === "\u007f" || ch === "\b") {
        // Backspace / DEL — trim last char
        signal.inputBuffer = signal.inputBuffer.slice(0, -1);
      } else if (ch === "\u0003" || ch === "\u0004") {
        // Ctrl-C / Ctrl-D — abandon buffer and reset class
        signal.inputBuffer = "";
        signal.commandClass = "";
        signal.currentCommand = "";
      } else if (ch >= " " && ch !== "\u001b") {
        // Printable ASCII + beyond (printable). Skip ESC sequences.
        signal.inputBuffer += ch;
        // Hard cap — we don't need more than 200 chars for classification
        if (signal.inputBuffer.length > 200) signal.inputBuffer = signal.inputBuffer.slice(-200);
      }
    }
  }
  /**
   * Plan Phase 1 § 4.7 / Phase 2 § 3.2.5.
   * Was the user actively typing in this session within the grace window?
   * Used to suppress silence-based (T3) alerts — if the user interacted
   * seconds ago, they are obviously present and don't need a notification.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function isInInteractionGrace(signal: any, notifConfig: any) {
    if (!signal?.lastUserInteractionAt) return false;
    const graceMs = notifConfig?.userInteractionGraceMs ?? 10_000;
    return Date.now() - signal.lastUserInteractionAt < graceMs;
  }
  function prepareTerminalInput(sessionId: string, data: string, viewerId?: string, originWorkspaceId?: string): void {
    const isUserTyping = hasMeaningfulUserInput(data);
    if (!isUserTyping) return;
    // Before the reset, while an open dialog is still known as one.
    late.agentLivePrompts.onUserInput(sessionId, data);
    late.resetSessionSignal(sessionId);
    const signal = late.sessionSignals.get(sessionId);
    if (signal && !signal.hasUserInput) log.debug("first user input recorded", { sessionId });
    if (signal) {
      signal.hasUserInput = true;
      signal.lastUserInteractionAt = Date.now();
      updateCommandClassFromInput(signal, data);
      adaptiveRecordInteraction(sessionId);
    }
    late.taskRunner.onUserInput(sessionId, data);
    const descriptor = parseSessionId(sessionId);
    if (!descriptor) return;
    if (viewerId) {
      stampWorkspaceWorkedByTyping(resolveWorkOriginWorkspaceId(sessionId, originWorkspaceId));
    }
    const current = late.projectAlerts.get(descriptor.workspaceId);
    const alert = current?.alerts?.find((a) => a.panelId === descriptor.panelId);
    const pendingDecision =
      alert && (alert.kind === "question" || (alert.kind === "waiting" && alert.urgency === "urgent"));
    if (alert && !pendingDecision && Date.now() - new Date(alert.at).getTime() >= ATTENTION_MIN_DISPLAY_MS) {
      late.clearProjectAlerts(descriptor.workspaceId, descriptor.panelId);
      broadcastState();
    }
  }

  return {
    terminalReplay,
    clearTerminalReplay,
    destroyTerminalReplay,
    appendTerminalReplay,
    replyFrames,
    isInInteractionGrace,
    clearWorkspaceTerminalReplay,
    dropViewerFocus,
    api: {
      getSshConnectionState(sessionId: string): SshConnectionState | undefined {
        const session = late.sessions.sessions.get(sessionId);
        if (session?.status !== "running") return;
        const hostId = session.sshHostId || "";
        if (session.kind === "ssh") {
          const active = late.sessions.sshManager?.activeSessions.get(sessionId);
          if (active?.ready && !active.ended)
            return { sessionId, hostId, status: "connected", connected: true, security: active.security };
        } else if (session.sshSecurity) {
          return { sessionId, hostId, status: "process-running", connected: false, security: session.sshSecurity };
        }
      },
      getTerminalReplay(sessionId: string) {
        return { data: terminalReplay.snapshot(String(sessionId || "")).data };
      },
      /**
       * Sequence-aware snapshot for the remote subscribe handshake: returns the
       * stored output plus the `throughSeq` a client uses to drop duplicate live
       * frames. The plain HTTP/IPC `getTerminalReplay` above stays `{ data }` so
       * the Electron attach path is unchanged.
       */
      getTerminalReplaySnapshot(sessionId: string) {
        return terminalReplay.snapshot(String(sessionId || ""));
      },
      /** The subscribe answer for a renderer that opted into delta replay. */
      getTerminalReplayUpdate(sessionId: string, have?: { epoch: string; seq: number }) {
        return terminalReplay.update(String(sessionId || ""), have);
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      resizeSession(sessionId: any, size: any, viewerId?: string) {
        late.sessions.resizeSession(sessionId, size.cols, size.rows, getState(), size.cell);
        const session = late.sessions.sessions.get(sessionId);
        if (session && viewerId) lastResizeViewer.set(session, viewerId);
      },
      registerTerminalReplySource,
      writeToSession(
        sessionId: string,
        data: string,
        viewerId?: string,
        originWorkspaceId?: string,
        pointerArrival?: string,
        reply?: TerminalReply,
      ) {
        const id = String(sessionId);
        const input = String(data);
        if (typeof pointerArrival === "string") {
          clickSession(id, input, pointerArrival, viewerId, originWorkspaceId);
          return { ok: true };
        }
        // A focus report is the viewer's state, not input: no attention reset,
        // no "user interacted" — merely connecting a viewer produces one.
        if (consumeFocusReport(id, input, viewerId)) return { ok: true };
        if (isTerminalReply(input)) {
          const sender = viewerId || "__default__";
          if (!acceptTerminalReply(id, sender, reply)) return { ok: true };
        } else {
          prepareTerminalInput(id, input, viewerId, originWorkspaceId);
        }
        late.sessions.writeToSession(sessionId, data);
        return { ok: true };
      },
      submitToSession(sessionId: string, text: string, viewerId?: string, originWorkspaceId?: string) {
        prepareTerminalInput(sessionId, `${text}\r`, viewerId, originWorkspaceId);
        late.sessions.submitToSession(sessionId, text);
        return { ok: true };
      },
    },
  };
}
