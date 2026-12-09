import { userFacingMessage } from "./error-message.js";

/**
 * Turns the text of a failed GitHub request into something calm to show.
 *
 * The backend (`electron/backend/github-http-error.ts`) words a failure as
 * `GitHub request failed (403): Rate limited (secondary limit). Retry after 2026-12-09T17:49:55.249Z.` The
 * wrapper and the ISO time are technical: they belong in a tooltip, not in the pane. Every place that shows a
 * GitHub failure goes through here, so a rate limit reads the same in the inbox, Issues, Actions and Projects.
 */

export interface GitHubFailure {
  rateLimited: boolean;
  /** Which GitHub limit was hit, when the message says. */
  limit: "primary" | "secondary" | null;
  /** The HTTP status in `GitHub request failed (NNN)`, when present. */
  status: number | null;
  /** When requests are allowed again (epoch ms), when the message says. */
  retryAt: number | null;
  /** The provider's wording without the technical wrapper. */
  reason: string;
  /** The message as received, for the tooltip. */
  raw: string;
}

export interface GitHubFailureView {
  /** The sentence to show. */
  message: string;
  /** Only for a rate limit: the cooldown has passed and the next refresh is due. */
  retrying: boolean;
  rateLimited: boolean;
  /** Short technical text for a tooltip or a Details disclosure: status, limit kind, exact reset time. */
  detail: string;
}

const WRAPPER = /^GitHub request failed \((\d{3})\):\s*/;
const RETRY_AFTER = /Retry after (\d{4}-\d{2}-\d{2}T[\d:.]+Z)\.?/;

export function parseGitHubFailure(input: unknown, fallback = "GitHub could not complete the request."): GitHubFailure {
  const raw = userFacingMessage(input, fallback).trim() || fallback;
  const wrapped = WRAPPER.exec(raw);
  const status = wrapped ? Number(wrapped[1]) : null;
  const reason = (wrapped ? raw.slice(wrapped[0].length) : raw).trim();
  const rateLimited = status === 429 || /rate limit/i.test(reason);
  const limit = /\(primary limit\)/i.test(reason)
    ? "primary"
    : /\(secondary limit\)/i.test(reason)
      ? "secondary"
      : null;
  const time = RETRY_AFTER.exec(reason);
  const parsed = time ? Date.parse(time[1]!) : NaN;
  return {
    rateLimited,
    limit,
    status,
    retryAt: Number.isFinite(parsed) ? parsed : null,
    reason,
    raw,
  };
}

/** `45 s`, `3 min`, `1 h 5 min`. Rounds up so a countdown never shows "0 s" while time is left. */
export function formatWait(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

export function formatClock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function technicalDetail(failure: GitHubFailure): string {
  const parts: string[] = [];
  if (failure.status) parts.push(`HTTP ${failure.status}`);
  if (failure.rateLimited) {
    parts.push(
      failure.limit === "primary"
        ? "primary rate limit"
        : failure.limit === "secondary"
          ? "secondary rate limit"
          : "rate limit",
    );
    if (failure.retryAt) parts.push(`resets ${new Date(failure.retryAt).toISOString()}`);
  } else if (failure.reason) {
    parts.push(failure.reason);
  }
  return parts.join(" · ");
}

/**
 * The sentence for a failure at time `now`. `subject` is what the user called the connection ("mygh"); without
 * it the text says "GitHub". `autoRetry` is only for a pane that refreshes by itself: it may promise that
 * strIDEterm tries again. Everywhere else (a toast, a form, a button the user pressed) the text tells the user
 * when to try again and never promises a retry that does not happen.
 */
export function describeGitHubFailure(
  input: unknown,
  options: { subject?: string; now?: number; fallback?: string; autoRetry?: boolean } = {},
): GitHubFailureView {
  const failure = parseGitHubFailure(input, options.fallback);
  const now = options.now ?? Date.now();
  const detail = technicalDetail(failure);
  if (!failure.rateLimited) {
    // A bare provider sentence has nothing technical to add; only a status does.
    return { message: failure.reason, retrying: false, rateLimited: false, detail: failure.status ? detail : "" };
  }
  const subject = options.subject ? ` for ${options.subject}` : "";
  const autoRetry = options.autoRetry === true;
  if (failure.retryAt === null) {
    return {
      message: autoRetry
        ? `GitHub is temporarily limiting requests${subject}. strIDEterm will try again shortly.`
        : `GitHub is temporarily limiting requests${subject}. Wait a minute and try again.`,
      retrying: false,
      rateLimited: true,
      detail,
    };
  }
  if (failure.retryAt <= now) {
    return {
      message: autoRetry
        ? `GitHub was limiting requests${subject}. Retrying…`
        : `GitHub was limiting requests${subject}. You can try again now.`,
      retrying: autoRetry,
      rateLimited: true,
      detail,
    };
  }
  return {
    message: autoRetry
      ? `GitHub is temporarily limiting requests${subject}. strIDEterm will try again at ${formatClock(failure.retryAt)} (in ${formatWait(failure.retryAt - now)}).`
      : `GitHub is temporarily limiting requests${subject}. Try again after ${formatClock(failure.retryAt)}.`,
    retrying: false,
    rateLimited: true,
    detail,
  };
}

/** True for the backend's `GitHub request failed (NNN): …` wording, so shared code can leave other providers' text alone. */
export function isGitHubFailureText(text: string): boolean {
  return WRAPPER.test(text.trim());
}

/** `text` made readable when it is a GitHub request failure; any other text unchanged. */
export function readableGitHubFailure(text: string, subject?: string, autoRetry = false): string {
  return isGitHubFailureText(text) ? describeGitHubFailure(text, { subject, autoRetry }).message : text;
}
