import {
  createLimitMonitor,
  type LimitMonitorSession,
  relevantUsageSessions,
  usageLimitNotificationText,
} from "./agent-usage/limit-monitor.js";
import { createGeminiUsageObserver } from "./agent-usage/gemini.js";
import { createUsageAccountStore } from "./agent-usage/account-store.js";
import {
  type AgentUsageSettings,
  DEFAULT_AGENT_USAGE_SETTINGS,
  type AgentUsage,
  type UsageHistoryQuery,
} from "../shared/agent-usage.js";
import { createUsageHistoryStore } from "./agent-usage/history-store.js";
import path from "node:path";
import { createAgentUsageReader } from "./agent-usage/read.js";
import { createSessionId } from "./default-state.js";
import { errorMessage } from "../shared/error-message.js";
import type { AppState } from "../shared/types/state.js";
import type { UsageLimitWarning } from "../shared/usage-limit-warning.js";
import { buildExternalNotificationEvent } from "./notifications/external-notification-event.js";
import { readGeminiKnownAccounts } from "./agent-usage/gemini-accounts.js";
import type { TelegramManager } from "./telegram-manager.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { RuntimeDependencies } from "./runtime-context.js";
import type { createAgentHandoffs } from "./agent-handoff.js";
import type { createSessionSignal } from "./runtime-utils.js";
import type { createConversationHistory } from "./agent-conversations.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeUsageLate {
  readonly agentHandoffs: ReturnType<typeof createAgentHandoffs>;
  readonly sessionSignals: Map<string, ReturnType<typeof createSessionSignal>>;
}

export interface RuntimeUsageCtx {
  late: RuntimeUsageLate;
  broadcastState: () => void;
  userDataPath: string;
  getState: () => AppState;
  dependencies: RuntimeDependencies;
  sessions: Untyped;
  shared: RuntimeSharedState;
  usageTurns: Map<string, { promptAt: number; turnActive: boolean }>;
  telegramManager: TelegramManager;
  resolveProfileDisplayName: (profileId: string | undefined) => string;
  store: Untyped;
  getWindowProfileId: (windowId: string | undefined) => string | null;
  conversationHistory: Awaited<ReturnType<typeof createConversationHistory>>;
}

export function createRuntimeUsage(ctx: RuntimeUsageCtx) {
  const {
    late,
    broadcastState,
    userDataPath,
    getState,
    dependencies,
    sessions,
    shared,
    usageTurns,
    telegramManager,
    resolveProfileDisplayName,
    store,
    getWindowProfileId,
    conversationHistory,
  } = ctx;
  // Early warning about a usage limit running out under running agents (payload `usageWarnings`). The clock and
  // the decision when a reading is worth a CLI probe are further down, with the other usage timers.
  const usageLimitMonitor = createLimitMonitor({
    log,
    onRaised: (warning) => notifyUsageLimit(warning),
    onChange: () => broadcastState(),
    writeSnapshot: (sessionId) => late.agentHandoffs.writeSnapshot(sessionId),
  });
  const geminiUsage = createGeminiUsageObserver();
  const usageAccounts = createUsageAccountStore(userDataPath);
  const agentUsageSettings = (): AgentUsageSettings => getState().settings.agentUsage ?? DEFAULT_AGENT_USAGE_SETTINGS;
  const usageIntervalMs = () => agentUsageSettings().intervalMinutes * 60_000;
  // Same rule as the history window's gap detection: a longer silence starts a new row instead of stretching one.
  const usageHistory = createUsageHistoryStore(path.join(userDataPath, "usage-history.sqlite"), {
    extendWithinMs: () => Math.max(3 * usageIntervalMs(), 30 * 60_000),
  });
  const createUsageReader = () =>
    dependencies.readAccountUsage ??
    createAgentUsageReader(usageAccounts, {
      // The runtime's recording clock and each window's poll run out of phase; a reading that lasts until just
      // before the next scheduled check keeps them at one CLI probe per interval. Refresh still forces a read.
      cacheMs: () => Math.max(45_000, usageIntervalMs() - 15_000),
      history: {
        isRecording: () => agentUsageSettings().enabled && agentUsageSettings().recordHistory,
        record: usageHistory.record,
        samplesForWindow: usageHistory.samplesForWindow,
      },
    });
  let readAccountUsage = createUsageReader();
  const USAGE_HISTORY_FIRST_CHECK_MS = 15_000;
  let usageHistoryTimer: NodeJS.Timeout | undefined;
  let usageHistoryKick: NodeJS.Timeout | undefined;
  // History must keep filling while no window shows Usage, so the runtime reads on its own clock.
  function armUsageHistoryTimer(firstCheckMs: number): void {
    clearInterval(usageHistoryTimer);
    clearTimeout(usageHistoryKick);
    usageHistoryTimer = undefined;
    usageHistoryKick = undefined;
    const settings = agentUsageSettings();
    if (!settings.enabled || !settings.recordHistory) return;
    const check = () => void readAccountUsage(false).catch(() => undefined);
    usageHistoryKick = setTimeout(check, firstCheckMs);
    usageHistoryKick.unref?.();
    usageHistoryTimer = setInterval(check, settings.intervalMinutes * 60_000);
    usageHistoryTimer.unref?.();
  }
  let usageLimitTimer: NodeJS.Timeout | undefined;
  let usageLimitKick: NodeJS.Timeout | undefined;
  let usageLimitStopped = false;
  const usageLimitsOn = () => !usageLimitStopped && agentUsageSettings().enabled && agentUsageSettings().limitWarnings;
  function usageLimitSessions(): LimitMonitorSession[] {
    return getState().workspaces.flatMap((workspace) =>
      workspace.panels.flatMap((panel) => {
        const sessionId = createSessionId(workspace.id, panel.id);
        if (sessions.sessions.get(sessionId)?.status !== "running") return [];
        const signal = late.sessionSignals.get(sessionId);
        return [
          {
            sessionId,
            workspace,
            panel,
            running: true,
            managed:
              workspace.kind === "task" ||
              workspace.kind === "automation" ||
              Boolean(shared.automationRunner?.ownsSession(sessionId)),
            turnActive: usageTurns.get(sessionId)?.turnActive ?? signal?.turnActive === true,
            lastPromptAt: Math.max(
              usageTurns.get(sessionId)?.promptAt ?? 0,
              signal?.lastPromptAt ?? 0,
              // An agent without hooks reports no prompt; the user's own input is the only sign it is in use.
              signal?.hasUserInput && !signal.hookCapable ? signal.lastUserInteractionAt : 0,
            ),
          },
        ];
      }),
    );
  }
  function feedUsageLimitMonitor(readings: AgentUsage[]): void {
    if (!usageLimitsOn()) return;
    // Also called from `readAgentUsage`: a failing warning must not fail the Usage panel.
    try {
      usageLimitMonitor.update(readings, usageLimitSessions(), agentUsageSettings());
    } catch (error) {
      log.warn("usage limit warning failed", { err: errorMessage(error) });
    }
  }
  async function checkUsageLimits(): Promise<void> {
    if (!usageLimitsOn()) return;
    // Nobody to warn: the CLIs are not probed.
    if (!usageLimitMonitor.hasRelevantSession(usageLimitSessions())) {
      usageLimitMonitor.clear();
      return;
    }
    feedUsageLimitMonitor(await readAccountUsage(false));
  }
  function armUsageLimitTimer(firstCheckMs: number): void {
    clearInterval(usageLimitTimer);
    clearTimeout(usageLimitKick);
    usageLimitTimer = undefined;
    usageLimitKick = undefined;
    if (!usageLimitsOn()) return;
    const check = () =>
      void checkUsageLimits().catch((error: unknown) =>
        log.warn("usage limit check failed", { err: errorMessage(error) }),
      );
    usageLimitKick = setTimeout(check, firstCheckMs);
    usageLimitKick.unref?.();
    usageLimitTimer = setInterval(check, usageIntervalMs());
    usageLimitTimer.unref?.();
  }
  function stopHistoryTimers(): void {
    clearInterval(usageHistoryTimer);
    clearTimeout(usageHistoryKick);
    usageLimitStopped = true;
  }
  function stopLimitTimers(): void {
    clearInterval(usageLimitTimer);
    clearTimeout(usageLimitKick);
  }
  /** The warnings as the payload carries them: tabs closed since the last reading are left out. */
  function usageLimitWarnings(state: AppState): UsageLimitWarning[] {
    const present = (workspaceId: string, sessionId: string) =>
      sessions.sessions.has(sessionId) &&
      Boolean(
        state.workspaces
          .find((workspace) => workspace.id === workspaceId)
          ?.panels.some((panel) => createSessionId(workspaceId, panel.id) === sessionId),
      );
    return usageLimitMonitor.active().flatMap((warning) => {
      const open = warning.sessions.filter((session) => present(session.workspaceId, session.sessionId));
      return open.length || warning.managedSessions ? [{ ...warning, sessions: open }] : [];
    });
  }
  // Never through raiseAlert: a panel holds one alert, so this would replace a pending question.
  function notifyUsageLimit(warning: UsageLimitWarning): void {
    const state = getState();
    // A warning about task or automation tabs only names no tab, so it leads to the first of those.
    const workspaceId =
      warning.sessions[0]?.workspaceId ??
      relevantUsageSessions(usageLimitSessions(), Date.now(), process.platform).find(
        (session) => session.profileId === warning.profileId && session.provider === warning.provider,
      )?.workspaceId ??
      "";
    const workspaceName = state.workspaces.find((workspace) => workspace.id === workspaceId)?.name || "";
    const { title, detail } = usageLimitNotificationText(warning, Date.now());
    shared.externalNotificationEvents.emit(
      "event",
      buildExternalNotificationEvent({
        eventId: warning.id,
        dedupeKey: warning.id,
        profileId: warning.profileId,
        workspaceId,
        kind: "usage",
        urgency: "normal",
        title,
        detail,
        workspaceName,
      }),
    );
    void telegramManager
      .forwardAlert({
        alertId: warning.id,
        workspaceId,
        panelId: "",
        workspaceName,
        panelTitle: "Usage",
        kind: "usage",
        urgency: "normal",
        title,
        detail,
        workspaceProfileId: warning.profileId,
        workspaceProfileName: resolveProfileDisplayName(warning.profileId),
      })
      .catch((error: unknown) =>
        log.warn("usage limit notification could not be forwarded", { err: errorMessage(error) }),
      );
  }

  function start(): void {
    armUsageHistoryTimer(USAGE_HISTORY_FIRST_CHECK_MS);
    armUsageLimitTimer(USAGE_HISTORY_FIRST_CHECK_MS);
  }

  return {
    usageLimitWarnings,
    geminiUsage,
    stopHistoryTimers,
    stopLimitTimers,
    usageHistory,
    start,
    api: {
      readGeminiUsage: geminiUsage.readGeminiUsage,
      usageAccounts,
      invalidateUsageAccounts() {
        readAccountUsage = createUsageReader();
      },
      async updateAgentUsageSettings(patch: Partial<AgentUsageSettings>): Promise<AgentUsageSettings> {
        const previous = agentUsageSettings();
        await store.mutate((draft: AppState) => {
          draft.settings.agentUsage = { ...(draft.settings.agentUsage ?? DEFAULT_AGENT_USAGE_SETTINGS), ...patch };
        });
        // A warning raised under another threshold, or before warnings were turned off, goes at once.
        if (!usageLimitsOn() || agentUsageSettings().warnAtPercent !== previous.warnAtPercent)
          usageLimitMonitor.clear();
        broadcastState();
        armUsageHistoryTimer(0);
        armUsageLimitTimer(0);
        return agentUsageSettings();
      },
      async listAgentConversations(windowId: string) {
        const profile = getWindowProfileId(windowId);
        if (!profile) throw new Error("The calling profile is no longer available.");
        const result = await conversationHistory.list(profile, getState().workspaces, (viewId) =>
          sessions.hasSession(viewId) ? shared.liveConversations.get(viewId) : undefined,
        );
        if (getWindowProfileId(windowId) !== profile) return [];
        return result;
      },
      listUsageHistorySeries() {
        return usageHistory.listSeries();
      },
      queryUsageHistory(query: UsageHistoryQuery) {
        return usageHistory.query(query);
      },
      async readAgentUsage(sessionId?: string, forceRefresh = false) {
        if (!agentUsageSettings().enabled) return [];
        const [accounts, listed] = await Promise.all([readAccountUsage(forceRefresh), readGeminiKnownAccounts()]);
        feedUsageLimitMonitor(accounts);
        // Gemini's metadata may describe a different login from the selected terminal.
        const terminal = geminiUsage.readGeminiUsage(sessionId);
        return [...accounts, listed.length ? { ...terminal, otherAccounts: listed } : terminal];
      },
    },
  };
}
