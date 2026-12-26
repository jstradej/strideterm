/**
 * Short, human-readable age for a card chip. "5m", "2h", "3d", "1w". Empty
 * string for missing / unparseable timestamps so the chip renders nothing
 * rather than "Invalid Date". Future timestamps (clock skew) coalesce to "now".
 *
 * Shared between the workspace card renderer and the Git Stashes tab so both
 * surfaces format ages identically.
 */
export function formatSyncAge(fetchedAt: number, now = Date.now()): string {
  const elapsedMinutes = Math.max(0, Math.floor((now - fetchedAt) / 60_000));
  if (!elapsedMinutes) return "<1m";
  const days = Math.floor(elapsedMinutes / 1440);
  const hours = Math.floor((elapsedMinutes % 1440) / 60);
  const minutes = elapsedMinutes % 60;
  if (days) return `${days}d${hours ? ` ${hours}h` : ""}`;
  if (hours) return `${hours}h${minutes ? ` ${minutes}m` : ""}`;
  return `${elapsedMinutes}m`;
}

/** The "ago" style keeps older items relative too, e.g. "3mo ago". */
export function formatRelativeAge(
  iso: string | undefined | null,
  now = Date.now(),
  style: "chip" | "ago" = "chip",
): string {
  if (!iso) return "";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  const suffix = style === "ago" ? " ago" : "";
  if (seconds < 45) return style === "ago" ? "just now" : "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m${suffix}`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h${suffix}`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d${suffix}`;
  const weeks = Math.round(days / 7);
  if (weeks < 8) return `${weeks}w${suffix}`;
  if (style === "ago") {
    const months = Math.round(days / 30.44);
    return months < 12 ? `${months}mo ago` : `${Math.round(days / 365.25)}y ago`;
  }
  // Beyond ~2 months, fall back to a short locale date — at that point
  // "10w" / "20w" stops being meaningful and a concrete date is clearer.
  try {
    return new Date(then).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  } catch {
    return `${weeks}w`;
  }
}

/**
 * A spelled-out age for reading rather than a chip: "just now", "5 minutes ago", "yesterday", "3 weeks ago".
 * Beyond about two months it is a date with the year. Empty for missing or unparseable timestamps.
 */
export function formatRelativeAgeLong(iso: string | undefined | null, now = Date.now()): string {
  if (!iso) return "";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 45) return "just now";
  const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return relative.format(-minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return relative.format(-hours, "hour");
  const days = Math.round(hours / 24);
  if (days < 7) return relative.format(-days, "day");
  const weeks = Math.round(days / 7);
  if (weeks < 8) return relative.format(-weeks, "week");
  return new Date(then).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** The exact local date and time, for a tooltip beside a spelled-out age. */
export function formatExactTime(iso: string | undefined | null): string {
  if (!iso) return "";
  const then = Date.parse(iso);
  return Number.isNaN(then)
    ? ""
    : new Date(then).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
