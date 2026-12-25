import { AsyncLocalStorage } from "node:async_hooks";
import { type JiraRequestErrorCode } from "./jira-request-error.js";

export const MAX_ERROR_BODY_BYTES = 4096;

/** Time a write must still have when it leaves; with less, it is not sent rather than likely to end `unknown`. */
export const JIRA_WRITE_MIN_WINDOW_MS = 5_000;

export const callBudget = new AsyncLocalStorage<{ deadlineAt: number; open: boolean }>();
export const refusalLoggedAt = new Map<string, number>();

export function jqlStringLiteral(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function normalizeJiraProjectKeys(value: readonly string[] | undefined, maxKeys = 50): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxKeys) throw new Error(`Select no more than ${maxKeys} Jira projects.`);
  const keys = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") throw new Error("A Jira project key is invalid.");
    const key = item.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_]{0,19}$/.test(key)) throw new Error("A Jira project key is invalid.");
    keys.add(key);
  }
  return [...keys].sort();
}

export function jiraProjectScopeClause(projectKeys: readonly string[] | undefined): string | undefined {
  const keys = normalizeJiraProjectKeys(projectKeys, 100);
  return keys.length ? `project IN (${keys.map(jqlStringLiteral).join(", ")})` : undefined;
}

export function appendJiraJqlClause(jql: string, clause: string): string {
  const query = jql.trim();
  const split = splitJiraOrderBy(query);
  const combined = split.where ? `(${split.where}) AND ${clause}` : clause;
  const result = split.orderBy ? `${combined} ${split.orderBy}` : combined;
  if (result.length > 2000) throw new Error("JQL is too long (maximum 2000 characters).");
  return result;
}

export function applyJiraProjectScope(jql: string, projectKeys: readonly string[] | undefined): string {
  const clause = jiraProjectScopeClause(projectKeys);
  if (!clause) return jql.trim();
  const split = splitJiraOrderBy(jql.trim());
  if (split.where === clause || isCanonicalScopedWhere(split.where, clause)) return jql.trim();
  return appendJiraJqlClause(jql, clause);
}

export function isCanonicalScopedWhere(where: string, clause: string): boolean {
  const suffix = ` AND ${clause}`;
  if (!where.endsWith(suffix)) return false;
  const group = where.slice(0, -suffix.length).trim();
  if (!group.startsWith("(") || !group.endsWith(")")) return false;
  let quote: '"' | "'" | undefined;
  let depth = 0;
  for (let index = 0; index < group.length; index++) {
    const character = group[index];
    if (quote) {
      if (character === "\\") index++;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") quote = character;
    else if (character === "(") depth++;
    else if (character === ")") {
      depth--;
      if (depth === 0 && index !== group.length - 1) return false;
      if (depth < 0) return false;
    }
  }
  return depth === 0 && quote === undefined;
}

export function splitJiraOrderBy(jql: string): { where: string; orderBy: string } {
  let quote: '"' | "'" | undefined;
  let depth = 0;
  for (let index = 0; index < jql.length; index++) {
    const character = jql[index];
    if (quote) {
      if (character === "\\") index++;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === "(") {
      depth++;
      continue;
    }
    if (character === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && (index === 0 || /\s/.test(jql[index - 1] || ""))) {
      const match = /^ORDER\s+BY\b/i.exec(jql.slice(index));
      if (match)
        return {
          where: jql.slice(0, index).trim(),
          orderBy: jql.slice(index).trim(),
        };
    }
  }
  return { where: jql, orderBy: "" };
}
export interface JiraCacheMetadata {
  source: "cache" | "network";
  fetchedAt: number;
  stale: boolean;
  refreshError?: { code: JiraRequestErrorCode; message: string; retryAfterMs?: number };
}
export interface JiraReadOptions {
  cacheOnly?: boolean;
  forceRefresh?: boolean;
  refreshInBackground?: boolean;
  projectKeys?: readonly string[];
}
export type JiraWriteReconcileActor = { kind: "cloud"; accountId: string } | { kind: "data-center"; name: string };

export interface JiraConnection {
  id: string;
  profileId: string;
  label: string;
  issueKeyPrefixes?: string[];
  defaultJql?: string;
  projectKeys?: string[];
  pollSeconds?: number;
  enabled: boolean;
  deployment: "cloud" | "data-center";
  webUrl: string;
  apiBaseUrl: string;
  cloudId?: string;
  auth: {
    kind: "cloud-api-token" | "dc-pat" | "dc-apim";
    secretRef?: string;
    passphraseRef?: string;
    email?: string;
  };
  subscriptionHeaderName?: string;
  clientCertificatePath?: string;
  accountPurpose: "personal" | "technical";
  verifiedIdentity?: JiraUserRef;
  ownIdentity?: JiraUserRef;
  status?: "connected" | "needs-login" | "unavailable";
  health?: { state: JiraRequestErrorCode | "verified"; checkedAt: string; retryAfterMs?: number };
}

export type JiraUserRef =
  | { kind: "cloud"; accountId: string; displayName: string }
  | { kind: "data-center"; key?: string; name: string; displayName: string };

export interface JiraIssueRef {
  provider: "jira";
  connectionId: string;
  issueId: string;
  issueKey: string;
}
export interface JiraIssue {
  ref: JiraIssueRef;
  summary: string;
  status: string;
  statusId?: string;
  statusCategory?: "new" | "indeterminate" | "done";
  issueType: string;
  projectKey: string;
  updated: string;
  assignee?: string;
  assigneeRef?: JiraUserRef;
  cache?: JiraCacheMetadata;
  priority?: string;
  reporter?: string;
  created?: string;
  resolution?: string;
  labels?: string[];
  components?: string[];
  versions?: string[];
  issueLinks?: Array<{
    type: string;
    direction: "inward" | "outward";
    issueKey: string;
    summary?: string;
    status?: string;
  }>;
  url: string;
  /** Present only on lazy issue detail responses; never included in inbox/search summaries. */
  description?: string;
  /** Safe semantic Markdown for detail rendering; plain description remains the preview/search value. */
  descriptionMarkdown?: string;
  /** Jira's own rendering of the description; untrusted HTML for the renderer to sanitize, never for agents. */
  descriptionHtml?: string;
  attachments?: JiraAttachment[];
}
export interface JiraAttachment {
  id: string;
  fileName: string;
  mediaType: string;
  sizeBytes: number;
}
export interface JiraBoard {
  id: number;
  name: string;
  type: "scrum" | "kanban";
  location?: { projectKey?: string; projectName?: string };
}

export interface JiraBoardQuickFilter {
  id: number;
  name: string;
  description?: string;
  jql: string;
  position: number;
}

export function safeUrl(value: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid URL.`);
  }
  if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1")
    throw new Error(`${label} must use HTTPS.`);
  if (url.username || url.password || url.search || url.hash)
    throw new Error(`${label} must not contain credentials, query, or fragment.`);
  return url;
}

export const JIRA_DONE_WITHIN_DAYS = [7, 14, 30, 90] as const;

/** Like Jira's Kanban sub-filter: the plain board view hides completed issues that have not changed recently. */
export function jiraDoneWithinJql(
  mode: "issues" | "backlog" | "sprints",
  days: number | undefined,
): string | undefined {
  if (mode !== "issues" || days === undefined) return undefined;
  if (!(JIRA_DONE_WITHIN_DAYS as readonly number[]).includes(days))
    throw new Error("Invalid Jira completed-issue window.");
  return `(statusCategory != Done OR updated >= -${days}d)`;
}
