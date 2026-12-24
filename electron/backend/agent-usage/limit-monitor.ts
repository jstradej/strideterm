/**
 * Early warning that a default Claude or Codex sign-in is running out while agents work on it.
 *
 * `evaluateLimitWarnings` is pure: clock, readings, tabs and platform come in as arguments. `createLimitMonitor`
 * keeps what has to survive between readings (no flapping, one notification per warning). The runtime owns the timer
 * and decides when a reading is worth a CLI probe.
 */
import { createHash } from "node:crypto";
import { parseAgentCommand } from "../../shared/agent-ssh.js";
import type { AgentUsage, UsageHistoryProvider, UsageWindow } from "../../shared/agent-usage.js";
import { isSandboxedPanel } from "../../shared/sandbox-eligibility.js";
import { assessUsagePace, formatQuotaPercent } from "../../shared/usage-pace.js";
import { LIMIT_WARNING_HORIZON_MS, type UsageLimitWarning } from "../../shared/usage-limit-warning.js";
import { errorMessage } from "../../shared/error-message.js";
import type { Logger } from "../logger.js";

/** A tab counts as working for this long after its last prompt. */
const RECENT_PROMPT_MS = 60 * 60_000;
/** Providers report a reset time that moves by minutes between readings of the same cycle. */
const RESET_JITTER_MS = 10 * 60_000;
/** A raised warning is withdrawn only this far below the threshold, so it does not flap around it. */
const CLEAR_MARGIN_PERCENT = 5;
const PROVIDERS: readonly UsageHistoryProvider[] = ["claude", "codex"];

export interface LimitMonitorSession {
  sessionId: string;
  workspace: { id: string; profileId?: string; kind?: string; sandboxEnabled?: boolean };
  panel: { command?: string; launch?: unknown; hostedBy?: unknown; sandboxShell?: boolean };
  /** The PTY of the tab is running on this machine. */
  running: boolean;
  /** A task or automation tab: it waits for the reset by itself. */
  managed: boolean;
  turnActive: boolean;
  /** Unix ms of the last prompt (or, for an agent without hooks, the user's last input), 0 when there was none. */
  lastPromptAt: number;
}

export interface RelevantSession {
  sessionId: string;
  workspaceId: string;
  profileId: string;
  provider: UsageHistoryProvider;
  managed: boolean;
}

/** Tabs that are working on the default sign-in of a provider right now. */
export function relevantUsageSessions(
  sessions: readonly LimitMonitorSession[],
  now: number,
  platform: NodeJS.Platform,
): RelevantSession[] {
  return sessions.flatMap((session) => {
    const { workspace, panel } = session;
    if (!session.running || panel.launch || panel.hostedBy) return [];
    // A command with an env prefix or a wrapper is not parsed as an agent, so a tab on another
    // CLAUDE_CONFIG_DIR / CODEX_HOME set in its command is left out by construction. Keep it that way: its account
    // is not the one being read.
    const provider = parseAgentCommand(panel.command)?.provider;
    if (provider !== "claude" && provider !== "codex") return [];
    // On macOS an isolated agent has its own sign-in, so which account it uses is unknown.
    if (platform === "darwin" && isSandboxedPanel(workspace, panel)) return [];
    const recent = session.lastPromptAt > 0 && now - session.lastPromptAt <= RECENT_PROMPT_MS;
    if (!session.turnActive && !recent) return [];
    return [
      {
        sessionId: session.sessionId,
        workspaceId: workspace.id,
        profileId: workspace.profileId || "default",
        provider,
        managed: session.managed,
      },
    ];
  });
}

interface WindowReading {
  window: UsageWindow;
  checkedAt: number;
}

interface WindowMemory {
  provider: UsageHistoryProvider;
  /** Reset time the current cycle is known by; later readings jitter around it. */
  cycleResetsAt?: number;
  /** Last reading, kept so that a failed probe does not withdraw a warning. */
  last?: WindowReading;
  /** profileId → when the warning was first raised in this cycle. */
  raised: Map<string, string>;
}

export type LimitMemory = Map<string, WindowMemory>;

export interface LimitEvaluationInput {
  now: number;
  platform: NodeJS.Platform;
  warnAtPercent: number;
  readings: readonly AgentUsage[];
  sessions: readonly LimitMonitorSession[];
  memory: LimitMemory;
}

const isProvider = (value: string): value is UsageHistoryProvider => (PROVIDERS as readonly string[]).includes(value);

function forecast({ window, checkedAt }: WindowReading): number | undefined {
  const pace = assessUsagePace(window, checkedAt);
  return pace.state === "slow-down" ? pace.reachesLimitAt : undefined;
}

function warns(reading: WindowReading, warnAtPercent: number, now: number): boolean {
  if (reading.window.usedPercent >= warnAtPercent) return true;
  const reachesLimitAt = forecast(reading);
  return reachesLimitAt !== undefined && reachesLimitAt - now <= LIMIT_WARNING_HORIZON_MS;
}

function isExhausted({ window, checkedAt }: WindowReading): boolean {
  return (
    assessUsagePace(window, checkedAt).state === "exhausted" || (window.usedPercent === 100 && window.rounded !== true)
  );
}

/** Brings the remembered windows up to date with the readings. */
function observe(memory: LimitMemory, readings: readonly AgentUsage[], now: number): void {
  for (const entry of readings) {
    if (!isProvider(entry.provider) || entry.unavailable) continue;
    const seen = new Set<string>();
    for (const window of entry.windows) {
      if (window.resetsAt !== undefined && window.resetsAt <= now) continue;
      const key = JSON.stringify([entry.provider, entry.account?.key ?? "", window.label, window.scope ?? ""]);
      seen.add(key);
      const known = memory.get(key) ?? { provider: entry.provider, raised: new Map<string, string>() };
      if (window.resetsAt !== undefined) {
        if (known.cycleResetsAt === undefined) known.cycleResetsAt = window.resetsAt;
        else if (Math.abs(window.resetsAt - known.cycleResetsAt) > RESET_JITTER_MS) {
          known.cycleResetsAt = window.resetsAt;
          known.raised.clear();
        }
      }
      known.last = { window, checkedAt: entry.checkedAt };
      memory.set(key, known);
    }
    // A readable provider that no longer reports a window (or reports another account) ends it. The cycle's reset
    // time stays, so a window that comes back gets the same id.
    for (const [key, known] of memory) {
      if (known.provider !== entry.provider || seen.has(key)) continue;
      known.last = undefined;
      known.raised.clear();
    }
  }
  for (const known of memory.values()) {
    const resetsAt = known.last?.window.resetsAt;
    if (resetsAt !== undefined && resetsAt <= now) {
      known.last = undefined;
      known.raised.clear();
    }
  }
}

function alternativesFor(
  provider: UsageHistoryProvider,
  input: LimitEvaluationInput,
): UsageLimitWarning["alternatives"] {
  return input.readings.flatMap((entry) => {
    if (!isProvider(entry.provider) || entry.provider === provider || entry.unavailable) return [];
    const open = entry.windows.filter((w) => w.resetsAt === undefined || w.resetsAt > input.now);
    const accountWide = open.filter((w) => !w.scope);
    if (!accountWide.length) return [];
    if (accountWide.some((window) => warns({ window, checkedAt: entry.checkedAt }, input.warnAtPercent, input.now)))
      return [];
    return [{ provider: entry.provider, usedPercent: Math.max(...accountWide.map((w) => w.usedPercent)) }];
  });
}

/** One warning per window and profile. Updates `memory` with what has been raised. */
export function evaluateLimitWarnings(input: LimitEvaluationInput): UsageLimitWarning[] {
  const { now, warnAtPercent, memory } = input;
  observe(memory, input.readings, now);
  const relevant = relevantUsageSessions(input.sessions, now, input.platform);
  const warnings: UsageLimitWarning[] = [];
  for (const [key, known] of memory) {
    const reading = known.last;
    if (!reading) continue;
    const onProvider = relevant.filter((session) => session.provider === known.provider);
    const profiles = new Set(onProvider.map((session) => session.profileId));
    for (const profileId of known.raised.keys()) if (!profiles.has(profileId)) known.raised.delete(profileId);
    for (const profileId of profiles) {
      const holds = known.raised.has(profileId)
        ? reading.window.usedPercent >= warnAtPercent - CLEAR_MARGIN_PERCENT || forecast(reading) !== undefined
        : warns(reading, warnAtPercent, now);
      if (!holds) {
        known.raised.delete(profileId);
        continue;
      }
      const since = known.raised.get(profileId) ?? new Date(now).toISOString();
      known.raised.set(profileId, since);
      const level = isExhausted(reading) ? "exhausted" : "near";
      const { window } = reading;
      const reachesLimitAt = forecast(reading);
      const mine = onProvider.filter((session) => session.profileId === profileId);
      warnings.push({
        // The key holds the account key, which is why only a hash of it leaves this module.
        id: `usage-${createHash("sha256")
          .update(JSON.stringify([key, known.cycleResetsAt ?? null, level, profileId]))
          .digest("hex")
          .slice(0, 24)}`,
        profileId,
        provider: known.provider,
        level,
        windowLabel: window.label,
        ...(window.scope ? { scope: window.scope } : {}),
        usedPercent: window.usedPercent,
        ...(reachesLimitAt !== undefined ? { reachesLimitAt } : {}),
        ...(known.cycleResetsAt !== undefined ? { resetsAt: known.cycleResetsAt } : {}),
        since,
        sessions: mine
          .filter((session) => !session.managed)
          .map(({ sessionId, workspaceId }) => ({ sessionId, workspaceId })),
        managedSessions: mine.filter((session) => session.managed).length,
        alternatives: alternativesFor(known.provider, input),
      });
    }
  }
  return warnings;
}

/** Title and detail of the external notification. It never names the account. */
export function usageLimitNotificationText(warning: UsageLimitWarning, now: number): { title: string; detail: string } {
  const provider = warning.provider === "claude" ? "Claude" : "Codex";
  const agents = warning.sessions.length + warning.managedSessions;
  const resetsAt = warning.resetsAt === undefined ? null : new Date(warning.resetsAt);
  const reset = !resetsAt
    ? ""
    : ` Resets at ${resetsAt.toLocaleString("en-GB", {
        ...(resetsAt.toDateString() === new Date(now).toDateString() ? {} : { day: "numeric", month: "short" }),
        hour: "2-digit",
        minute: "2-digit",
      })}.`;
  return {
    title: `${provider} ${warning.windowLabel} limit ${formatQuotaPercent(warning.usedPercent)} used`,
    detail: `${agents} ${agents === 1 ? "agent is" : "agents are"} running.${reset}`,
  };
}

export interface LimitMonitorOptions {
  now?: () => number;
  platform?: NodeJS.Platform;
  log: Logger;
  /** Once per warning id and app run. */
  onRaised: (warning: UsageLimitWarning) => void;
  /** The list of active warnings really changed. */
  onChange: () => void;
  /** Saves handoff files for a tab and returns their relative directory. It must never write to a terminal. */
  writeSnapshot?: (sessionId: string) => Promise<string | undefined>;
}

export function createLimitMonitor(options: LimitMonitorOptions) {
  const now = options.now ?? Date.now;
  const platform = options.platform ?? process.platform;
  const memory: LimitMemory = new Map();
  const seenIds = new Set<string>();
  /** `<warning id> <session id>` → snapshot directory, so later readings keep it. */
  const snapshots = new Map<string, string>();
  let active: UsageLimitWarning[] = [];

  const withSnapshots = (warning: UsageLimitWarning): UsageLimitWarning => ({
    ...warning,
    sessions: warning.sessions.map((session) => {
      const snapshot = snapshots.get(`${warning.id} ${session.sessionId}`);
      return snapshot ? { ...session, snapshot } : session;
    }),
  });

  function publish(next: UsageLimitWarning[]): void {
    const changed = JSON.stringify(next) !== JSON.stringify(active);
    active = next;
    if (changed) options.onChange();
  }

  async function saveSnapshots(warning: UsageLimitWarning): Promise<void> {
    for (const { sessionId } of warning.sessions) {
      try {
        const directory = await options.writeSnapshot?.(sessionId);
        if (!directory) continue;
        snapshots.set(`${warning.id} ${sessionId}`, directory);
        publish(active.map(withSnapshots));
      } catch (error) {
        options.log.warn("automatic handoff snapshot failed", { sessionId, err: errorMessage(error) });
      }
    }
  }

  return {
    update(
      readings: readonly AgentUsage[],
      sessions: readonly LimitMonitorSession[],
      settings: { warnAtPercent: number; autoSnapshot: boolean },
    ): void {
      const next = evaluateLimitWarnings({
        now: now(),
        platform,
        warnAtPercent: settings.warnAtPercent,
        readings,
        sessions,
        memory,
      }).map(withSnapshots);
      const raised = next.filter((warning) => !seenIds.has(warning.id));
      for (const warning of raised) seenIds.add(warning.id);
      publish(next);
      for (const warning of raised) {
        options.onRaised(warning);
        if (settings.autoSnapshot) void saveSnapshots(warning);
      }
    },
    hasRelevantSession(sessions: readonly LimitMonitorSession[]): boolean {
      return relevantUsageSessions(sessions, now(), platform).length > 0;
    },
    /** Drops the warnings. What was already notified stays known. */
    clear(): void {
      for (const known of memory.values()) known.raised.clear();
      publish([]);
    },
    active(): UsageLimitWarning[] {
      return active;
    },
  };
}
