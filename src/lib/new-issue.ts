/** Shared by the three "New issue" forms of the central search (GitHub, GitLab, Gitea). */
import { userFacingMessage } from "./error-message.js";

// `12`, `#12`, `owner/repo#12`, `group/project!7`, a URL, or an issue path pasted without its scheme.
const REFERENCE = /^(?:#?\d+|\S*[#!]\d+|\S*:\/\/\S*|\S+\/(?:issues|work_items|pulls?|merge_requests)\/\d+\/?)$/iu;

/** The searched text as the title of a new issue, or "" when the user searched for an existing one by reference. */
export function issueTitleFromQuery(query: string): string {
  const text = query.trim();
  return REFERENCE.test(text) ? "" : text.slice(0, 255);
}

/**
 * True when a failed creation may still have reached the provider: the request got no answer on the way to the
 * desktop (the phone's relay gives up after 30 s), or the desktop says the provider may have accepted it.
 */
export function mayHaveBeenCreated(cause: unknown): boolean {
  const error = cause as { isRemoteTransport?: boolean; kind?: string; statusCode?: number } | null;
  if (error?.isRemoteTransport) {
    if (error.kind === "network" || [0, 408, 502, 503, 504, 524, 530].includes(error.statusCode ?? 0)) return true;
  }
  return /\bmay have accepted\b/u.test(userFacingMessage(cause, ""));
}
