import type { UsageLimitWarning } from "../../electron/shared/usage-limit-warning.js";
import { formatQuotaPercent } from "../../electron/shared/usage-pace.js";
import { formatMoment, withoutScope } from "./usage-advice.js";

export function limitProviderName(provider: UsageLimitWarning["provider"]): string {
  return provider === "claude" ? "Claude" : "Codex";
}

/** "Claude weekly limit for Opus". Codex labels already carry the scope, so it is not named twice. */
export function limitName(warning: UsageLimitWarning): string {
  const { scope, windowLabel } = warning;
  const window = scope ? withoutScope(windowLabel, scope) : windowLabel;
  return [limitProviderName(warning.provider), window, "limit", scope ? `for ${scope}` : ""].filter(Boolean).join(" ");
}

export function limitHeadline(warning: UsageLimitWarning): string {
  return warning.level === "exhausted"
    ? `${limitName(warning)} used up`
    : `${limitName(warning)} ${formatQuotaPercent(warning.usedPercent)} used`;
}

/** When it runs out and when it comes back, in the user's local time. */
export function limitTimes(warning: UsageLimitWarning, now = Date.now()): string {
  const parts: string[] = [];
  if (warning.level !== "exhausted" && warning.reachesLimitAt !== undefined) {
    parts.push(`At this pace it runs out ${formatMoment(warning.reachesLimitAt, now)}`);
  }
  if (warning.resetsAt !== undefined) parts.push(`Resets ${formatMoment(warning.resetsAt, now)}`);
  return parts.join(". ");
}

/** The one time the slim banner has room for: when it runs out, else when it comes back. */
export function limitNextTime(warning: UsageLimitWarning, now = Date.now()): string {
  if (warning.level !== "exhausted" && warning.reachesLimitAt !== undefined) {
    return `Runs out about ${formatMoment(warning.reachesLimitAt, now)}`;
  }
  return limitTimes(warning, now);
}

export function limitAgents(warning: UsageLimitWarning): string {
  const count = warning.sessions.length + warning.managedSessions;
  return `${count} ${count === 1 ? "agent" : "agents"} on this sign-in`;
}

export const MANAGED_WAIT_TEXT = "Task and automation tabs wait for the reset by themselves.";
