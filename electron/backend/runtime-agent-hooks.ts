import { recordHook as metricsRecordHook, getMetrics } from "./notifications/metrics.js";
import { parseSessionId } from "./default-state.js";
import { findWorkspace, type PermissionIdentity, type createSessionSignal } from "./runtime-utils.js";
import type { WorkspaceState, AppState, NotificationSettings } from "../shared/types/state.js";
import { isCodexApproval } from "./notifications/codex-terminal-notifications.js";
import { classifyHookEvent } from "./notifications/classifier.js";
import { randomUUID } from "node:crypto";
import { buildNotifyUrl } from "./notify-server.js";
import path from "node:path";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { configureClaudeHook, removeClaudeHook, detectClaudeHookStatus } from "./claude-hook-config.js";
import { configureGeminiHook, removeGeminiHook, detectGeminiHookStatus } from "./gemini-hook-config.js";
import { configureCodexHook, removeCodexHook, detectCodexHookStatus } from "./codex-hook-config.js";
import { configureCopilotHook, removeCopilotHook, detectCopilotHookStatus } from "./copilot-hook-config.js";
import { configureOpencodeHook, removeOpencodeHook, detectOpencodeHookStatus } from "./opencode-hook-config.js";
import type { createRuntimeAttentionManager } from "./runtime-attention.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";
import type { createRuntimePermissions } from "./runtime-permissions.js";
import type { createConversationHistory } from "./agent-conversations.js";
import type { createAgentLivePrompts } from "./agent-live-prompt.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");
// Entries of a Stop hook's `background_tasks` that are agents; the rest are shells, monitors and the like.
const IN_FLIGHT_AGENT_TASKS = new Set(["subagent", "teammate", "workflow"]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeAgentHooksLate {
  readonly getSessionSignal: ReturnType<typeof createRuntimeAttentionManager>["getSessionSignal"];
  readonly cancelPromptTimer: ReturnType<typeof createRuntimeAttentionManager>["cancelPromptTimer"];
  readonly projectAlerts: ReturnType<typeof createRuntimeAttentionManager>["projectAlerts"];
  readonly clearProjectAlerts: ReturnType<typeof createRuntimeAttentionManager>["clearProjectAlerts"];
  readonly taskRunner: AgentTaskRunner;
  readonly addProjectAlert: ReturnType<typeof createRuntimeAttentionManager>["addProjectAlert"];
  readonly isSessionCurrentlyVisible: ReturnType<typeof createRuntimeAttentionManager>["isSessionCurrentlyVisible"];
  readonly isSessionVisible: ReturnType<typeof createRuntimeAttentionManager>["isSessionVisible"];
  readonly resetSessionSignal: ReturnType<typeof createRuntimeAttentionManager>["resetSessionSignal"];
  readonly sessionSignals: ReturnType<typeof createRuntimeAttentionManager>["sessionSignals"];
}

export interface RuntimeAgentHooksCtx {
  late: RuntimeAgentHooksLate;
  getState: () => AppState;
  store: { mutate: (_update: (_draft: AppState) => void) => Promise<unknown> };
  getNotificationConfig: (state?: AppState) => NotificationSettings;
  shared: RuntimeSharedState;
  conversationHistory: Awaited<ReturnType<typeof createConversationHistory>>;
  discardPermissionOffers: ReturnType<typeof createRuntimePermissions>["discardPermissionOffers"];
  clearRateLimitSuspicion: (sessionId: string) => void;
  clearProgramStatus: (signal: ReturnType<typeof createSessionSignal>) => void;
  setSessionActivity: (signal: Untyped, activity: string, opts?: { exitCode?: number | null }) => void;
  broadcastState: () => void;
  matchesPermissionResult: ReturnType<typeof createRuntimePermissions>["matchesPermissionResult"];
  dropPendingPermission: ReturnType<typeof createRuntimePermissions>["dropPendingPermission"];
  agentLivePrompts: ReturnType<typeof createAgentLivePrompts>;
  usageTurns: Map<string, { promptAt: number; turnActive: boolean }>;
  attentionContext: {
    visibleSessionIds: Set<string>;
    recentlyVisibleUntil: Map<string, number>;
    visibleByViewer: Map<string, Set<string>>;
    focusedByViewer: Map<string, Set<string>>;
  };
  takePendingPermission: ReturnType<typeof createRuntimePermissions>["takePendingPermission"];
  raiseAlert: (opts: Untyped) => boolean;
  userDataPath: string;
  startAgentNotifyServer: () => Promise<void>;
  notifySecret: string;
}

export function createRuntimeAgentHooks(ctx: RuntimeAgentHooksCtx) {
  const {
    late,
    getState,
    getNotificationConfig,
    shared,
    conversationHistory,
    discardPermissionOffers,
    clearRateLimitSuspicion,
    clearProgramStatus,
    setSessionActivity,
    broadcastState,
    matchesPermissionResult,
    dropPendingPermission,
    agentLivePrompts,
    usageTurns,
    attentionContext,
    takePendingPermission,
    raiseAlert,
    userDataPath,
    startAgentNotifyServer,
    notifySecret,
  } = ctx;
  /**
   * Decide whether a shell-completion alert (OSC 133;D, prompt-pattern, shell
   * exit) should reach the user. Agent sessions always pass — this gate only
   * filters non-agent paths. The user can opt back in per-panel via
   * `panel.alertsForceOn` for cases like a long-running build script in a
   * shell tab where they DO want the "command finished" ping.
   */
  function isShellAlertAllowed(
    signal: { agentLike?: boolean } | null | undefined,

    panel: { alertsForceOn?: boolean } | null | undefined,
    state = getState(),
  ): boolean {
    if (signal?.agentLike) return true;
    if (panel?.alertsForceOn) return true;
    return !getNotificationConfig(state).agentsOnly;
  }
  /**
   * Dispatch a Claude Code hook event (Phase 0 § 3.2.b).
   *
   * Pipeline:
   *   1. Record on session signal (hookCapable, lastHookAt, lastHookType).
   *   2. Task runner first dibs (onHookEvent) — task workspaces own their
   *      sessions and must not be alerted through the user pipeline.
   *   3. Classify via classifyHookEvent → user-facing or system-only.
   *   4. Side-effects (e.g. UserPromptSubmit resets busy, lastPromptAt).
   *   5. User-level gating: hasUserInput, visibility, cooldown (urgent bypasses).
   *   6. Raise T1 alert at classified urgency.
   *
   * Accepts the new shape {sessionId, hook, subtype, payload} plus the legacy
   * {sessionId, notificationType} for back-compat with the IPC helper.
   */
  async function dispatchAgentHookEvent(
    event:
      | {
          sessionId?: string;
          hook?: string;
          subtype?: string;
          notificationType?: string;
          payload?: Record<string, unknown>;
        }
      | null
      | undefined,
  ) {
    const sessionId = event?.sessionId || "";
    const hook = event?.hook || "Notification";
    // The back-compat `notificationType` field is `subtype || "idle_prompt"`
    // (notify-server.ts), so falling back to it unconditionally made every
    // Stop / SubagentStop / UserPromptSubmit event log a bogus
    // `subtype: "idle_prompt"`. Only `Notification` carries a meaningful
    // subtype, so only it may consult the legacy field.
    const subtype = event?.subtype || (hook === "Notification" ? event?.notificationType || "" : "");
    // Claude sends a human sentence with Notification hooks ("Claude needs
    // your permission to use Bash"). It is the only thing that says WHAT the
    // agent is asking about until a PermissionRequest summary is available.
    const hookMessage = typeof event?.payload?.message === "string" ? event.payload.message : "";

    log.debug("agent hook event received", { sessionId, hook, subtype });
    metricsRecordHook(hook, event?.payload?.status);

    // --- Short-circuit: probe events from testClaudeHook() ---
    // These never reach task runner or user pipeline.  They exist only to
    // confirm that notify.mjs can successfully POST to notify-server and
    // be dispatched.  Payload carries { probe_id: "<uuid>" }.
    const probeId = event?.payload?.probe_id;
    if (probeId && shared.hookProbeListeners.has(probeId)) {
      const resolve = shared.hookProbeListeners.get(probeId);
      shared.hookProbeListeners.delete(probeId);
      log.debug("hook probe received", { probeId, sessionId });
      try {
        resolve({ ok: true, sessionId, hook, subtype });
      } catch (err) {
        log.warn("probe resolver threw", { err: (err as Error).message });
      }
      return;
    }

    if (!sessionId) {
      log.debug("hook ignored: no sessionId");
      return;
    }

    // The run already owns the panel while restartSession waits for the old CLI to exit.
    // Its final hooks (including SessionEnd) belong to that CLI until terminal:spawned.
    if (shared.automationRestartingSessions.has(sessionId)) {
      log.debug("hook ignored: replacing automation agent", { sessionId, hook });
      return;
    }

    const descriptor = parseSessionId(sessionId);
    if (!descriptor) {
      log.debug("hook ignored: unparseable sessionId", { sessionId });
      return;
    }

    // --- 1. Record on signal (for hook gating in detector) ---
    const state = getState();
    const project = findWorkspace(state, descriptor.workspaceId) as WorkspaceState | null;
    const panel = project?.panels.find((p) => p.id === descriptor.panelId) || null;
    if (
      panel &&
      (panel.command === "__files__" ||
        panel.command === "__sftp__" ||
        panel.command === "__task-dashboard__" ||
        panel.command === "__automation-dashboard__" ||
        /^https?:\/\//i.test(panel.command))
    ) {
      log.debug("hook ignored: target is not a terminal panel", { sessionId, workspaceKind: project?.kind });
      return;
    }
    // Per-attempt diagnostics never make a terminal hook-capable, end a
    // turn or acknowledge a dialog. An unsuccessful attempt can be retried.
    if (hook === "PreModelRequest" || hook === "PostModelRequest") return;
    const signal = late.getSessionSignal(sessionId, project, panel);
    const payload = event?.payload ?? {};
    const providerSession = String(payload.session_id || "");
    const turn = String(payload.prompt_id || payload.turn_id || "");
    const sessionStart = hook === "SessionStart";
    if ((sessionStart || hook === "UserPromptSubmit") && project && panel && !payload.agent_id) {
      conversationHistory.record(project, panel, payload.session_id);
      shared.liveConversations.set(sessionId, providerSession);
    } else if (
      hook === "SessionEnd" &&
      !payload.agent_id &&
      shared.liveConversations.get(sessionId) === providerSession
    ) {
      shared.liveConversations.delete(sessionId);
    }
    const abnormalEnd = hook === "Interrupt" || hook === "StopFailure" || hook === "SessionEnd";
    const codexPermission = hook === "CodexPermissionRequest";
    const quotaResumed = hook === "Notification" && subtype === "quota_auto_resume_fired";
    const quotaEnded = quotaResumed || (hook === "Notification" && subtype === "quota_auto_resume_disabled");
    const elicitationResult =
      hook === "ElicitationResult" ||
      (hook === "Notification" && ["elicitation_response", "elicitation_complete"].includes(subtype));
    // A terminal can host multiple CLI sessions. Delayed teardown from an
    // earlier session or turn must not pause its replacement.
    if (sessionStart) {
      if (!providerSession || payload.agent_id) return;
      const previousSession = signal.hookSessionId;
      signal.hookSessionId = providerSession;
      if (previousSession && previousSession !== providerSession) {
        signal.pendingPermissions = [];
        signal.permissionPrompt = undefined;
        signal.elicitation = undefined;
        signal.hookTurnId = undefined;
        signal.interruptedTurn = false;
        signal.waitingRaised = false;
        signal.decisionSettled = false;
        signal.turnActive = false;
        signal.pendingAgentFinish = false;
        signal.activeSubagents = 0;
        signal.subagentIds?.clear();
        signal.busy = false;
        signal.outputBursts = 0;
        signal.lastAlertAt = 0;
        signal.lastHookAlertAt = 0;
        signal.completionHookCapable = false;
        signal.hookCapable = false;
        late.cancelPromptTimer(signal);
        discardPermissionOffers((record) => record.sessionId === sessionId, "session-changed");
        clearRateLimitSuspicion(sessionId);
        shared.lastRateLimitAlertAt.delete(sessionId);
        shared.codexTerminalNotifications.delete(sessionId);
        clearProgramStatus(signal);
        setSessionActivity(signal, "idle");
        const stale = late.projectAlerts
          .get(descriptor.workspaceId)
          ?.alerts.find((a) => a.panelId === descriptor.panelId);
        if (
          stale &&
          ((stale.detail?.startsWith("hook:") && (stale.kind === "question" || stale.kind === "waiting")) ||
            stale.detail === "terminal:codex:question" ||
            stale.detail?.startsWith("rate-limited:"))
        ) {
          late.clearProjectAlerts(descriptor.workspaceId, descriptor.panelId);
          broadcastState();
        }
        if (shared.automationRunner?.ownsSession(sessionId)) await shared.automationRunner.setDialog(sessionId, false);
      }
      // The shell reported the agent's own command as running. The agent has no turn yet, so it only waits for one;
      // a SessionStart inside a turn (compact) keeps the chip.
      if (signal.activity === "running" && !signal.turnActive && !signal.activeSubagents) {
        // The shell's own first prompt counts as a finished command. An issue batch would read that, on an idle tab,
        // as the agent's turn being over.
        signal.lastCommandFinishedAt = 0;
        setSessionActivity(signal, "idle");
      }
      return;
    } else if (hook === "UserPromptSubmit") {
      signal.hookSessionId = providerSession;
      signal.hookTurnId = turn;
      signal.interruptedTurn = false;
    } else {
      if (providerSession && signal.hookSessionId && providerSession !== signal.hookSessionId) return;
      if (
        !payload.agent_id &&
        turn &&
        signal.hookTurnId &&
        turn !== signal.hookTurnId &&
        hook !== "SubagentStart" &&
        hook !== "SubagentStop"
      )
        return;
      if (signal.interruptedTurn && (hook === "Stop" || hook === "SubagentStop" || hook === "SubagentStart")) return;
    }
    const currentAlert = late.projectAlerts
      .get(descriptor.workspaceId)
      ?.alerts.find((a) => a.panelId === descriptor.panelId);
    const currentDetail = currentAlert?.detail || "";
    const oscApproval = currentDetail === "terminal:codex:question" && isCodexApproval(currentAlert?.message || "");
    const protectedDecision =
      currentDetail === "companion:awaiting-user" ||
      currentDetail.startsWith("task-failed") ||
      currentDetail.startsWith("task-waiting");
    signal.hookCapable = true;
    if (hook === "Notification" || hook === "Stop" || hook === "SubagentStop") {
      signal.completionHookCapable = true;
    }
    signal.lastHookAt = Date.now();
    signal.lastHookType = subtype ? `${hook}:${subtype}` : hook;

    // A hook is evidence of an outcome; raw terminal keystrokes are not. In
    // particular, arrows and draft text must never dismiss a blocked question.
    const claudeOutcome = hook === "PermissionDenied" || hook === "PostToolBatch";
    const toolResult = hook === "PostToolUse" || hook === "PostToolUseFailure" || claudeOutcome;
    if (toolResult) {
      // A classifier denial or an entire batch may concern other tools.
      // Require a known Claude request, including the exact arguments.
      const matches = (identity: PermissionIdentity) => {
        if (!claudeOutcome) return matchesPermissionResult(identity, payload);
        if (
          identity.codex ||
          !identity.fingerprint ||
          !identity.claudeSessionId ||
          identity.claudeSessionId !== providerSession ||
          identity.agentId !== (payload.agent_id || "") ||
          (identity.promptId && identity.promptId !== payload.prompt_id)
        )
          return false;
        if (hook === "PostToolBatch") {
          const batch = payload.strideterm_batch_fingerprints;
          return Array.isArray(batch) && batch.includes(identity.fingerprint);
        }
        return identity.toolName === payload.tool_name && identity.fingerprint === payload.strideterm_tool_fingerprint;
      };
      if (claudeOutcome || payload.strideterm_tool_fingerprint) {
        const answered = signal.pendingPermissions.filter(matches);
        for (const entry of hook === "PostToolBatch" ? answered : answered.slice(0, 1)) {
          dropPendingPermission(signal, entry.requestId);
        }
      }
      if (!signal.permissionPrompt || !matches(signal.permissionPrompt)) return;
    }
    if (elicitationResult) {
      const dialog = signal.elicitation;
      if (
        !dialog ||
        (dialog.id && dialog.id !== payload.elicitation_id) ||
        dialog.agentId !== (payload.agent_id || "") ||
        (subtype === "elicitation_complete" && !dialog.url) ||
        (payload.mode && (payload.mode === "url") !== dialog.url)
      )
        return;
    }
    const turnBoundary = hook === "UserPromptSubmit" || hook === "Stop" || abnormalEnd;
    // A hook owns its turn. A late clear or "done" on the PTY cannot answer
    // an approval, complete a task, or replace a hook outcome.
    if (turnBoundary || toolResult || elicitationResult || quotaResumed) clearProgramStatus(signal);
    const quotaAlert =
      currentDetail.startsWith("hook:Notification:quota_auto_resume_") ||
      currentDetail.startsWith("rate-limited:claude");
    if (turnBoundary || toolResult || elicitationResult || (quotaEnded && quotaAlert)) {
      if (
        currentAlert &&
        !protectedDecision &&
        (currentAlert.kind === "question" ||
          (currentAlert.kind === "waiting" && currentAlert.urgency === "urgent") ||
          (quotaEnded && quotaAlert))
      ) {
        late.clearProjectAlerts(descriptor.workspaceId, descriptor.panelId);
        signal.waitingRaised = false;
        signal.decisionSettled = true;
        broadcastState();
      }
      signal.permissionPrompt = undefined;
      signal.elicitation = undefined;
    }
    if (quotaEnded || abnormalEnd || (hook === "Notification" && subtype === "quota_auto_resume_stale"))
      clearRateLimitSuspicion(sessionId);
    if (abnormalEnd || quotaResumed) {
      late.cancelPromptTimer(signal);
      signal.pendingAgentFinish = false;
      if (quotaResumed) {
        shared.lastRateLimitAlertAt.delete(sessionId);
        signal.interruptedTurn = false;
        signal.turnActive = true;
        setSessionActivity(signal, "running");
      } else {
        signal.interruptedTurn = true;
        signal.turnActive = false;
        signal.activeSubagents = 0;
        signal.subagentIds?.clear();
        signal.pendingPermissions = [];
        signal.busy = false;
        discardPermissionOffers((record) => record.sessionId === sessionId, "turn-ended");
        setSessionActivity(signal, hook === "StopFailure" ? "done" : "idle", { exitCode: 1 });
      }
    }

    if (!payload.agent_id) {
      // Before the task runner and automation, which consume some of these hooks.
      agentLivePrompts.onHook(sessionId, hook);
      if (hook === "UserPromptSubmit") usageTurns.set(sessionId, { promptAt: Date.now(), turnActive: true });
      else if (hook === "Stop" || abnormalEnd) {
        const turnState = usageTurns.get(sessionId);
        if (turnState) turnState.turnActive = false;
      }
    }

    // --- 2. Task runner first dibs ---
    try {
      const consumed = late.taskRunner.onHookEvent({ sessionId, hook, subtype });
      if (consumed) {
        log.info("hook consumed by task runner", { sessionId, hook, subtype });
        signal.lastHookAlertAt = Date.now();
        late.cancelPromptTimer(signal);
        return;
      }
    } catch (err) {
      log.warn("taskRunner.onHookEvent threw", { sessionId, hook, subtype, err: (err as Error).message });
      // Fall through to user pipeline — task runner errors must not eat events.
    }

    if (shared.automationRunner?.ownsSession(sessionId)) {
      // The runner injects the initial prompt itself; no human input event is required.
      signal.hasUserInput = true;
      if (abnormalEnd && (await shared.automationRunner.onHookEvent({ sessionId, hook }))) return;
      if (
        codexPermission ||
        [
          "permission_prompt",
          "elicitation_dialog",
          "elicitation_url_dialog",
          "agent_needs_input",
          "quota_auto_resume_stale",
        ].includes(subtype)
      ) {
        await shared.automationRunner.setDialog(sessionId, true);
      } else if (hook === "UserPromptSubmit" || toolResult || elicitationResult || (quotaEnded && quotaAlert)) {
        // A tool result proves the permission or elicitation was answered; silence does not.
        await shared.automationRunner.setDialog(sessionId, false);
      } else if (hook === "Stop") {
        await shared.automationRunner.setDialog(sessionId, false);
        if (await shared.automationRunner.idle(sessionId)) {
          late.cancelPromptTimer(signal);
          return;
        }
      }
    }

    // --- 3. Classify ---
    const classification = classifyHookEvent(hook, subtype, {
      error: payload.error,
      subagentCompletion: state.settings?.notifications?.subagentCompletion === true,
    });

    // --- 4. Side-effects for system-only events (applied regardless of gating) ---
    // Task workspaces run their own state machine (taskState) and are excluded
    // from the agent-activity dot, so the subagent counter must not touch them —
    // they also consume SubagentStop before this point, which would strand the
    // count. Interactive (non-task) agent sessions get the full treatment.
    const finished = applyHookSideEffects(signal, hook, subtype, event?.payload, project?.kind === "task");
    // Capture an actual turn boundary before visibility and notification cooldowns can suppress the alert.
    // Shell marks and failed turns can also flash "done", so the tab chip alone is not a completion record.
    if (finished && project && panel && project.kind !== "task" && signal.agentLike && signal.hasUserInput) {
      const at = new Date(signal.lastCommandFinishedAt).toISOString();
      ctx.store
        .mutate((draft) => {
          const current = draft.workspaces.find((ws) => ws.id === project.id);
          if (current && current.profileId === project.profileId && current.kind !== "task") {
            current.lastAgentFinishedAt = at;
          }
        })
        .then(() => broadcastState())
        .catch((error: unknown) => {
          log.warn("Could not save agent completion", { workspaceId: project.id, err: (error as Error)?.message });
        });
    }

    if (!classification.userFacing) {
      log.trace("hook system-only — no user alert", { sessionId, hook, subtype });
      return;
    }

    // --- 5. User-level gating ---
    if (classification.kind === "info") {
      // Activity only. Do not replace a decision/result, forward it, or
      // start a cooldown that would hide the real end of the parent turn.
      const existing = late.projectAlerts
        .get(descriptor.workspaceId)
        ?.alerts.find((a) => a.panelId === descriptor.panelId);
      if (existing && existing.kind !== "info") return;
      late.addProjectAlert({
        sessionId,
        projectId: descriptor.workspaceId,
        panelId: descriptor.panelId,
        title: panel?.title || descriptor.panelId,
        kind: "info",
        detail: classification.detail,
        message: classification.message,
      });
      broadcastState();
      return;
    }
    if (currentDetail === "companion:awaiting-user") return;
    if (protectedDecision && classification.kind === "error") return;
    if (classification.kind === "error" && hook !== "StopFailure" && currentAlert?.kind === "question" && !quotaAlert)
      return;
    if (classification.kind === "subagent_done" && currentAlert?.kind === "question") return;
    if (!signal.hasUserInput && classification.kind !== "error" && !codexPermission) {
      log.debug("hook ignored: no user input yet", { sessionId, hook, subtype });
      return;
    }
    // A `question` always gets through: the latch exists to stop a generic
    // `idle_prompt` from piling on top of an alert the user already has, not
    // to swallow a blocking question that arrived after one.
    if (signal.waitingRaised && classification.urgency !== "urgent" && classification.kind !== "question") {
      log.debug("hook ignored: waiting already raised (not urgent)", { sessionId, hook });
      return;
    }
    const freshTurn = signal.lastPromptAt > 0 && signal.lastPromptAt > signal.lastAlertAt;
    const currentlyVisible = late.isSessionCurrentlyVisible(sessionId);
    const recentlyVisible = !attentionContext.visibleSessionIds.has(sessionId) && late.isSessionVisible(sessionId);
    if (
      (currentlyVisible && classification.kind !== "question" && classification.urgency !== "urgent") ||
      (recentlyVisible && classification.urgency !== "urgent" && classification.kind !== "question" && !freshTurn)
    ) {
      log.trace("hook: session visible, resetting signal", { sessionId });
      late.resetSessionSignal(sessionId);
      return;
    }

    const notifConfig = getNotificationConfig(state);
    const now = Date.now();
    const cooldownMs = notifConfig.alertCooldownMs;
    const urgentCooldownMs = 3_000; // urgent has its own short cooldown, see plan § 3.2.c
    const effectiveCooldown = classification.urgency === "urgent" ? urgentCooldownMs : cooldownMs;
    const inCooldown = signal.lastAlertAt > 0 && now - signal.lastAlertAt < effectiveCooldown;
    // A PermissionRequest summary (`Bash: chmod +x deploy.sh`) beats Claude's
    // own sentence: it carries the exact tool name and its key argument, while
    // the hook message may be the bare "Claude needs your permission".
    const permission = takePendingPermission(signal, hook, subtype, event?.payload);
    const alertMessage = classification.message || permission?.summary || hookMessage;
    const codexIdentity = codexPermission
      ? {
          codex: true,
          claudeSessionId: providerSession,
          promptId: turn,
          agentId: String(payload.agent_id || ""),
          toolName: String(payload.tool_name || ""),
          fingerprint: String(payload.strideterm_tool_fingerprint || ""),
        }
      : undefined;
    if (codexIdentity && oscApproval && !signal.permissionPrompt) {
      // OSC arrived first. Keep its original alert ID so a phone acknowledgement
      // still applies, and attach tool identity only to the private signal.
      signal.permissionPrompt = codexIdentity;
      return;
    }
    const newElicitation =
      hook === "Notification" &&
      ["elicitation_dialog", "elicitation_url_dialog"].includes(subtype) &&
      !!payload.elicitation_id &&
      payload.elicitation_id !== signal.elicitation?.id;
    const newTool =
      codexPermission && (!signal.permissionPrompt || !matchesPermissionResult(signal.permissionPrompt, payload));
    const newError =
      classification.kind === "error" &&
      (currentDetail !== classification.detail || currentAlert?.message !== alertMessage);
    // A repeat signal for the same question can be coalesced. A changed
    // question must get its own identity, even when the previous one is snoozed.
    const distinctQuestion =
      classification.kind === "question" &&
      !late.projectAlerts
        .get(descriptor.workspaceId)
        ?.alerts.some(
          (alert) =>
            alert.panelId === descriptor.panelId &&
            alert.kind === "question" &&
            alert.detail === classification.detail &&
            alert.message === alertMessage,
        );
    const resultAfterDecision = classification.kind === "completed" && signal.decisionSettled;
    if (inCooldown && !distinctQuestion && !resultAfterDecision && !newTool && !newError && !newElicitation) {
      log.debug("hook ignored: cooldown active", {
        sessionId,
        urgency: classification.urgency,
        remainingMs: effectiveCooldown - (now - signal.lastAlertAt),
      });
      return;
    }

    // Repeat idle_prompt suppression: Claude Code occasionally re-fires
    // `Notification:idle_prompt` for the SAME waiting state (e.g. on focus
    // changes, periodic heartbeats, statusline redraws). If nothing the user
    // cares about has happened since the last alert, the second hook is
    // redundant noise.
    //
    // "Nothing happened" means ALL of:
    //   1. User has not submitted a new prompt to Claude since the last
    //      alert (`lastPromptAt <= lastAlertAt`). UserPromptSubmit is the
    //      authoritative "user sent work" signal — if they haven't, Claude
    //      is still in the same waiting state.
    //   2. Claude has not emitted substantial output since last alert
    //      (`outputBursts < 10`). Tiny status-line heartbeats bump bursts
    //      by 1-2, but a real new response is 20+ chunks; threshold of 10
    //      distinguishes them.
    //
    // Gated by `agentLike` so non-agent sessions (which don't track
    // outputBursts in the detector) aren't affected.
    //
    // Urgent (permission_prompt) always bypasses — those are blockers.
    const userSubmittedSinceAlert = signal.lastPromptAt > 0 && signal.lastPromptAt > signal.lastAlertAt;
    const substantialOutputSinceAlert = signal.outputBursts >= 10;
    if (
      hook === "Notification" &&
      subtype === "idle_prompt" &&
      classification.urgency !== "urgent" &&
      signal.agentLike &&
      signal.everAlerted &&
      !userSubmittedSinceAlert &&
      !substantialOutputSinceAlert
    ) {
      log.debug("hook ignored: repeat idle_prompt with no intervening activity", {
        sessionId,
        lastAlertAgeMs: now - signal.lastAlertAt,
        outputBursts: signal.outputBursts,
        userSubmittedSinceAlert,
      });
      return;
    }

    signal.lastHookAlertAt = now;
    late.cancelPromptTimer(signal);

    // --- 6. Raise T1 alert ---
    log.info("agent hook raising alert", {
      sessionId,
      hook,
      subtype,
      urgency: classification.urgency,
      detail: classification.detail,
      // Promoted to info (alongside the alert itself) so verifying the
      // question pipeline by hand doesn't require switching to trace.
      message: alertMessage,
    });
    const raised = raiseAlert({
      sessionId,
      projectId: descriptor.workspaceId,
      panelId: descriptor.panelId,
      title: panel?.title || descriptor.panelId,
      kind: classification.kind,
      tier: classification.tier ?? 1,
      urgency: classification.urgency,
      detail: classification.detail,
      message: alertMessage,
    });
    if (raised && classification.kind === "question") {
      // A delayed answer to the previous prompt must not clear its replacement.
      signal.permissionPrompt = codexIdentity;
      signal.elicitation = undefined;
    }
    if (raised && hook === "Notification" && ["elicitation_dialog", "elicitation_url_dialog"].includes(subtype)) {
      signal.elicitation = {
        id: String(payload.elicitation_id || ""),
        agentId: String(payload.agent_id || ""),
        url: subtype === "elicitation_url_dialog",
      };
    }
    if (raised && hook === "Notification" && subtype === "permission_prompt") {
      // Keep correlation data off the alert snapshot and out of mobile payloads.
      signal.permissionPrompt = {
        claudeSessionId: permission?.claudeSessionId || String(event?.payload?.session_id || ""),
        promptId: permission?.promptId || String(event?.payload?.prompt_id || ""),
        agentId: permission?.agentId || String(event?.payload?.agent_id || ""),
        toolName: permission?.toolName || String(event?.payload?.tool_name || ""),
        fingerprint: permission?.fingerprint || "",
      };
    }
  }
  /**
   * Side-effects applied to a session signal based on hook type.
   * Runs whether the event is user-facing or system-only. Returns true once the whole turn has finished.
   *
   * `isTaskWorkspace` gates the subagent-activity counter off for task
   * workspaces (they have their own state machine and consume SubagentStop
   * upstream, which would otherwise leave the count stranded).
   */
  function applyHookSideEffects(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    signal: any,
    hook: string,
    subtype: string,
    payload?: Record<string, unknown>,
    isTaskWorkspace = false,
  ): boolean | undefined {
    if (!signal) return;
    if (hook === "UserPromptSubmit") {
      // User started new work — prior idle state is stale.
      signal.agentLike = true;
      signal.hasUserInput = true;
      signal.lastPromptAt = Date.now();
      signal.lastUserInteractionAt = signal.lastPromptAt;
      signal.busy = false;
      signal.outputBursts = 0;
      signal.waitingRaised = false;
      // Background subagents outlive the turn, and Claude also sends this hook
      // when one of them reports back, so the identified ones stay counted.
      // Anonymous legacy starts can't be matched to a stop and are dropped.
      signal.turnActive = true;
      signal.pendingAgentFinish = false;
      signal.activeSubagents = signal.subagentIds?.size || 0;
      // Any permission request from the previous turn is settled by now —
      // the user typed, so they saw (and answered) whatever dialog there was.
      signal.pendingPermissions = [];
      late.cancelPromptTimer(signal);
      setSessionActivity(signal, "running");
      log.trace("UserPromptSubmit: reset busy/waitingRaised", { sessionId: signal.sessionId });
    } else if (hook === "Stop") {
      const completedTurn = !payload?.agent_id && (signal.turnActive || signal.pendingAgentFinish);
      // The turn is over, so a permission request that never produced a
      // permission_prompt is moot — drop it rather than let it decorate a
      // later, unrelated question. An uncommitted offer goes with it: outside
      // an active turn the request would be refused outright, and a commit
      // arriving late must not be answered on the strength of a turn that has
      // since ended.
      signal.pendingPermissions = [];
      if (signal.sessionId) {
        discardPermissionOffers((record) => record.sessionId === signal.sessionId, "turn-ended");
      }
      // Agent finished its turn. But a BACKGROUND subagent launched this turn
      // keeps working after Stop (Claude sits at its prompt "waiting for N
      // background agents") — keep the "running" chip/dot until the last
      // SubagentStop instead of flashing "done" while work is still happening.
      signal.turnActive = false;
      // Claude lists what is still in flight. With no agent there, a counted one
      // lost its SubagentStop (crashed agent, dropped hook) and would keep the
      // session "running" forever.
      const tasks = payload?.background_tasks;
      if (Array.isArray(tasks) && !tasks.some((task) => IN_FLIGHT_AGENT_TASKS.has(task?.type))) {
        signal.activeSubagents = 0;
        signal.subagentIds?.clear();
      }
      if (!isTaskWorkspace && signal.activeSubagents > 0) {
        signal.pendingAgentFinish = completedTurn;
        setSessionActivity(signal, "running");
      } else {
        signal.pendingAgentFinish = false;
        setSessionActivity(signal, "done", { exitCode: 0 });
        return completedTurn;
      }
    } else if (!isTaskWorkspace && hook === "SubagentStart") {
      const id = String(payload?.agent_id || "");
      signal.subagentIds ??= new Set<string>();
      if (id && signal.subagentIds.has(id)) return;
      if (id) signal.subagentIds.add(id);
      signal.activeSubagents++;
      setSessionActivity(signal, "running");
    } else if (!isTaskWorkspace && hook === "PreToolUse") {
      // Older configurations register PreToolUse with a matcher scoped to the
      // subagent-launching tool ("Agent" in current Claude Code, "Task" in
      // older builds), so any PreToolUse reaching us is a subagent start. The
      // tool_name check is defensive for the case a broader matcher is ever
      // installed. Reflects the subagent as "running" — including background
      // agents that outlive the turn's Stop (handled above).
      const toolName = typeof payload?.tool_name === "string" ? payload.tool_name : "";
      if (!toolName || toolName === "Agent" || toolName === "Task") {
        signal.activeSubagents = (signal.activeSubagents || 0) + 1;
        setSessionActivity(signal, "running");
      }
    } else if (!isTaskWorkspace && hook === "SubagentStop") {
      // A subagent finished. When the last one ends AND the turn is already
      // over, flash "done"; if the turn is still active, leave the chip as the
      // turn's own "running" — a mid-turn subagent finishing is not a turn
      // boundary (preserves the "SubagentStop does not mark the main agent
      // session done" behavior).
      const id = String(payload?.agent_id || "");
      // Legacy PreToolUse starts have no ID. An unknown stop can retire only
      // an anonymous start, never a different identified background agent.
      if (!(id && signal.subagentIds?.delete(id)) && signal.activeSubagents <= (signal.subagentIds?.size || 0)) return;
      signal.activeSubagents = Math.max(0, (signal.activeSubagents || 0) - 1);
      if (signal.activeSubagents === 0 && !signal.turnActive) {
        const completedTurn = signal.pendingAgentFinish;
        signal.pendingAgentFinish = false;
        setSessionActivity(signal, "done", { exitCode: 0 });
        return completedTurn;
      }
    }
    // Notification is informational only — leave chip state untouched; it
    // typically means "waiting for input" mid-turn, not a turn boundary.
    void subtype;
  }
  // Back-compat alias for IPC helper `notifyAgentHook`. dispatchAgentHookEvent
  // is async, but notify-server.ts invokes onNotification synchronously
  // (typed `(n) => void`) inside its own try/catch — that catch can only ever
  // see a SYNCHRONOUS throw, so a rejection from the async body would
  // otherwise become an unhandled rejection with no trace. Wrap so failures
  // are logged instead of silently vanishing.
  const handleAgentHookNotification = (event: Parameters<typeof dispatchAgentHookEvent>[0]): void => {
    void dispatchAgentHookEvent(event).catch((err: unknown) => {
      log.warn("hook dispatch failed", {
        sessionId: event?.sessionId,
        hook: event?.hook,
        err: (err as Error)?.message || String(err),
      });
    });
  };
  /**
   * End-to-end probe of a notification hook pipeline (Claude, Gemini, Codex,
   * Copilot, or Opencode).
   *
   * Spawns the installed notify.mjs with synthetic stdin containing a
   * probe UUID. Waits up to 2s for the dispatcher to receive it.
   * Returns { ok, elapsedMs?, reason?, logTail? }.
   *
   * Provider-neutral — every provider uses the same notify.mjs; this helper
   * just needs a detect/configure pair for the requested provider.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function runHookProbe({ detectStatus, configure }: { detectStatus: any; configure: any }) {
    const status = await detectStatus(userDataPath);
    if (status.status === "error") {
      return { ok: false, reason: "config-error", detail: status.error };
    }
    if (status.status !== "configured") {
      const cfg = await configure(userDataPath);
      if (!cfg.ok) return { ok: false, reason: "configure-failed", detail: cfg.error };
    }

    if (!shared.notifyServerHandle) await startAgentNotifyServer();
    if (!shared.notifyServerHandle) return { ok: false, reason: "notify-server-unavailable" };

    const probeId = randomUUID();
    const probeSessionId = `probe:${probeId}`;
    const probeUrl = buildNotifyUrl(shared.notifyServerHandle.port, probeSessionId, notifySecret);

    const receivedPromise = new Promise((resolve) => {
      shared.hookProbeListeners.set(probeId, resolve);
      setTimeout(() => {
        if (shared.hookProbeListeners.has(probeId)) {
          shared.hookProbeListeners.delete(probeId);
          resolve({ ok: false, reason: "timeout" });
        }
      }, 2000);
    });

    // Override STRIDETERM_NOTIFY_URL so the probe doesn't rely on
    // CLAUDE_PROJECT_DIR / notify-urls.json resolution.
    const scriptPath = path.join(userDataPath, "hooks", "notify.mjs");
    const startedAt = Date.now();
    let spawnError: Error | null = null;
    try {
      const child = spawn(process.execPath, [scriptPath, "Notification"], {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          STRIDETERM_NOTIFY_URL: probeUrl,
          STRIDETERM_SESSION_ID: probeSessionId,
          STRIDETERM_SESSION_TOKEN: "",
          CLAUDE_PROJECT_DIR: "",
        },
        stdio: ["pipe", "ignore", "ignore"],
      });
      child.on("error", (err) => {
        spawnError = err;
      });
      child.stdin.write(JSON.stringify({ notification_type: "probe", probe_id: probeId }));
      child.stdin.end();
    } catch (err) {
      shared.hookProbeListeners.delete(probeId);
      return { ok: false, reason: "spawn-failed", detail: (err as Error).message };
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: untyped probe result from dynamic hook spawn
    const result = (await receivedPromise) as any;
    const elapsedMs = Date.now() - startedAt;

    if (result?.ok) return { ok: true, elapsedMs };
    if (spawnError) {
      return { ok: false, reason: "spawn-error", detail: (spawnError as Error).message, elapsedMs };
    }

    // Timeout — surface hook.log tail so the user can see what happened.
    let logTail = "";
    try {
      const logPath = path.join(userDataPath, "logs", "hook.log");
      const raw = await readFile(logPath, "utf8");
      logTail = raw.split("\n").slice(-10).join("\n");
    } catch {
      /* no log yet */
    }
    return { ok: false, reason: "timeout", elapsedMs, logTail };
  }
  /**
   * One entry per agent hook-config provider. Generates the
   * configure/remove/status/test quartet below instead of 20 hand-written
   * one-liners — each provider module (claude/gemini/codex/copilot/opencode
   * -hook-config.js) exports the same configure/remove/detectStatus shape.
   */
  interface HookProviderTableEntry {
    id: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    configure: (userDataPath: string) => Promise<any>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    remove: () => Promise<any>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    detectStatus: (userDataPath: string) => Promise<any>;
  }
  const HOOK_PROVIDERS = [
    { id: "Claude", configure: configureClaudeHook, remove: removeClaudeHook, detectStatus: detectClaudeHookStatus },
    { id: "Gemini", configure: configureGeminiHook, remove: removeGeminiHook, detectStatus: detectGeminiHookStatus },
    { id: "Codex", configure: configureCodexHook, remove: removeCodexHook, detectStatus: detectCodexHookStatus },
    {
      id: "Copilot",
      configure: configureCopilotHook,
      remove: removeCopilotHook,
      detectStatus: detectCopilotHookStatus,
    },
    {
      id: "Opencode",
      configure: configureOpencodeHook,
      remove: removeOpencodeHook,
      detectStatus: detectOpencodeHookStatus,
    },
  ] as const satisfies readonly HookProviderTableEntry[];
  type HookProviderId = (typeof HOOK_PROVIDERS)[number]["id"];
  // Method names are derived from HOOK_PROVIDERS' ids so the public runtime
  // API surface (relied on by ipc.ts / remote-server.ts) stays fully typed
  // even though the implementations below are generated from the table.
  type HookProviderHandlers = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    [Id in HookProviderId as `configure${Id}Hook`]: () => Promise<any>;
  } & {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    [Id in HookProviderId as `remove${Id}Hook`]: () => Promise<any>;
  } & {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    [Id in HookProviderId as `get${Id}HookStatus`]: () => Promise<any>;
  } & {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    [Id in HookProviderId as `test${Id}Hook`]: () => Promise<any>;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const hookProviderHandlers: Record<string, (...args: any[]) => any> = {};
  for (const provider of HOOK_PROVIDERS) {
    hookProviderHandlers[`configure${provider.id}Hook`] = () => provider.configure(userDataPath);
    hookProviderHandlers[`remove${provider.id}Hook`] = () => provider.remove();
    hookProviderHandlers[`get${provider.id}HookStatus`] = () => provider.detectStatus(userDataPath);
    hookProviderHandlers[`test${provider.id}Hook`] = () =>
      runHookProbe({ detectStatus: provider.detectStatus, configure: provider.configure });
  }
  const typedHookProviderHandlers = hookProviderHandlers as unknown as HookProviderHandlers;

  return {
    handleAgentHookNotification,
    isShellAlertAllowed,
    typedHookProviderHandlers,
    api: {
      /** Test hook: the session signal map (pendingPermission, waitingRaised, …). */
      _sessionSignalsForTest() {
        return late.sessionSignals;
      },
      notifyAgentHook(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        sessionId: any,
        notificationType = "idle_prompt",
        hook = "Notification",
        payload: Record<string, unknown> = {},
      ) {
        log.debug("notifyAgentHook called", { sessionId, hook, notificationType });
        // dispatchAgentHookEvent is async; this IPC handler is sync (fire-and-
        // forget), so an unguarded rejection here would be an unhandled
        // rejection with no sessionId context.
        void dispatchAgentHookEvent({
          sessionId,
          hook,
          subtype: notificationType,
          notificationType,
          payload,
        }).catch((err: unknown) => {
          log.warn("hook dispatch failed", { sessionId, hook, err: (err as Error)?.message || String(err) });
        });
      },
      runHookProbe,
      /**
       * Expose notification-pipeline metrics for the About dialog / diagnostics.
       * Pure read — returns a snapshot.
       */
      getNotificationMetrics() {
        return getMetrics();
      },
    },
  };
}
