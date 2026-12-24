export interface UsageWindow {
  label: string;
  usedPercent: number;
  /** The CLI displayed a rounded percentage, including at the 100% boundary. */
  rounded?: boolean;
  /** Duration of the provider's reported usage window, when known. */
  durationMinutes?: number;
  /** Provider-reported model or pool scope; absent means account-wide. */
  scope?: string;
  /** Unix timestamp in milliseconds. */
  resetsAt?: number;
  /** Locally recorded readings of the current cycle, oldest first; present only while history recording is on. */
  samples?: UsageSample[];
}

export interface UsageSample {
  /** Unix ms. */
  t: number;
  /** Percent used, 0..100. */
  used: number;
}

/** Provider-granted credits that each reset the account's quota once. */
export interface UsageResetCredits {
  available: number;
  /** Unix ms, ascending, for the available credits whose expiry is known. */
  expiresAt: number[];
}

/** Identity and quota for one independently authenticated CLI configuration. */
export interface UsageAccountReading {
  account?: { label: string; key: string };
  windows: UsageWindow[];
  resetCredits?: UsageResetCredits;
}

/** A tracked configuration, a past reading, or metadata for an additional account. */
export interface UsageAccountSnapshot {
  id: string;
  label: string;
  status: "separate-login" | "last-seen" | "listed" | "candidate";
  /** This login returned quota without an account identity. Its local label may name a folder. */
  identityUnknown?: true;
  checkedAt?: number;
  windows?: UsageWindow[];
  unavailable?: string;
  removable?: boolean;
  sameAsDefault?: true;
}

/** Default local account quotas, or an observation from the selected Gemini terminal. */
export interface AgentUsage extends UsageAccountReading {
  provider: "claude" | "codex" | "gemini";
  checkedAt: number;
  otherAccounts?: UsageAccountSnapshot[];
  unavailable?: string;
}

export const USAGE_INTERVAL_OPTIONS = [1, 2, 5, 10, 15, 30, 60] as const;

/** Desktop-owned preferences for checking and locally recording agent quota. */
export interface AgentUsageSettings {
  enabled: boolean;
  intervalMinutes: number;
  recordHistory: boolean;
  /** Warn when a default sign-in's usage limit is close or used up while agents run on it. */
  limitWarnings: boolean;
  warnAtPercent: number;
  /** Save handoff files when a warning appears. It only writes files, never into a terminal. */
  autoSnapshot: boolean;
}

export const USAGE_WARN_PERCENT_OPTIONS = [75, 80, 85, 90, 95] as const;

export const DEFAULT_AGENT_USAGE_SETTINGS: AgentUsageSettings = {
  enabled: true,
  intervalMinutes: 5,
  recordHistory: false,
  limitWarnings: true,
  warnAtPercent: 90,
  autoSnapshot: false,
};

export type UsageHistoryProvider = "claude" | "codex";

export interface UsageHistorySeries {
  provider: UsageHistoryProvider;
  accountKey: string;
  accountLabel: string;
  windowLabel: string;
  /** Empty when the window is account-wide. */
  scope: string;
  durationMinutes?: number;
  /** Unix ms of the first and the last recorded check. */
  firstCheckedAt: number;
  lastCheckedAt: number;
  /** Stored rows, not checks: unchanged readings share one row. */
  count: number;
}

export interface UsageHistoryQuery {
  provider: UsageHistoryProvider;
  accountKey: string;
  windowLabel: string;
  scope: string;
  from: number;
  to: number;
  maxPoints: number;
}

export interface UsageHistoryPoint {
  /** Unix ms of the first check this point stands for. */
  t: number;
  /** Unix ms of the last check with the same reading; at least `t`. */
  until: number;
  used: number;
  resetsAt: number | null;
  credits: number | null;
}
