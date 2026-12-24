import type { UsageHistoryProvider } from "./agent-usage.js";

/** The limit is warned about when its forecast says it runs out within this time and before it resets. */
export const LIMIT_WARNING_HORIZON_MS = 30 * 60_000;

/**
 * A usage limit of the default Claude or Codex sign-in that is close or used up while agents run on it.
 *
 * One entry per limit AND profile, listed in `payload.usageWarnings` while it holds. Broadcast, so it never names the
 * account: its label is the user's e-mail.
 */
export interface UsageLimitWarning {
  /** Stable for one limit, one reset cycle, one level and one profile. */
  id: string;
  profileId: string;
  provider: UsageHistoryProvider;
  level: "near" | "exhausted";
  windowLabel: string;
  /** Model or pool the limit is for; absent means the whole account. */
  scope?: string;
  usedPercent: number;
  /** Unix ms of the forecast end of the quota, when it comes before the reset. */
  reachesLimitAt?: number;
  /** Unix ms. */
  resetsAt?: number;
  /** ISO time the warning was first raised. */
  since: string;
  /** Tabs of this profile that work on this sign-in and can be handed over. */
  sessions: { sessionId: string; workspaceId: string; snapshot?: string }[];
  /** Task and automation tabs on this sign-in. They wait for the reset by themselves. */
  managedSessions: number;
  /** Other providers whose account-wide limits have room. */
  alternatives: { provider: UsageHistoryProvider; usedPercent: number }[];
}

export interface UsageWarningsState {
  active: UsageLimitWarning[];
}
