/// <reference types="node" />
import { createHash } from "node:crypto";
import { access } from "node:fs/promises";

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

import { REVIEW_PROVIDERS, REVIEW_PROVIDER_IDS, type ReviewProviderId } from "../../shared/review-providers.js";
import { sanitizePathSegment } from "../../shared/review-source-identity.js";
import { errorMessage } from "../../shared/error-message.js";

export { sanitizePathSegment };

export function trimTrailingSlash(value: unknown): string {
  return String(value || "")
    .trim()
    .replace(/\/+$/, "");
}

export function normalizeReviewRoot(value: unknown, defaultRoot: string): string {
  return trimTrailingSlash(value || defaultRoot);
}

export function stripRefsPrefix(value: unknown): string {
  return String(value || "").replace(/^refs\/heads\//, "");
}

export function parseDate(value: unknown): number {
  const timestamp = new Date((value as string | number | Date) || 0).getTime();
  return Number.isFinite(timestamp) ? timestamp : 0;
}

export function toIsoOrNull(timestamp: number | null | undefined): string | null {
  return timestamp ? new Date(timestamp).toISOString() : null;
}

export function firstNonEmpty(...values: unknown[]): string {
  return values.map((value) => String(value || "").trim()).find(Boolean) || "";
}

export function normalizeRemoteUrl(value: unknown): string {
  return trimTrailingSlash(
    String(value || "")
      .trim()
      .replace(/\.git$/i, ""),
  ).toLowerCase();
}

export function shortPathKey(value: unknown, fallback = "item"): string {
  const normalized = sanitizePathSegment(value, fallback).toLowerCase();
  const digest = createHash("sha1")
    .update(String(value || fallback))
    .digest("hex")
    .slice(0, 10);
  const prefix = normalized.slice(0, 8).replace(/^-|-$/g, "") || fallback;
  return `${prefix}-${digest}`;
}

export async function exists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function createEmptySnapshot() {
  return {
    connections: [],
    inbox: {
      needsMyReview: [],
      myPullRequests: [],
      recentlyUpdated: [],
      needsAttention: [],
    },
    trackedPullRequests: {},
    pullRequests: {},
    reviewActivity: [],
    sync: {
      running: false,
      lastStartedAt: null,
      lastCompletedAt: null,
    },
  };
}

export function extractErrorText(error: unknown): string {
  return errorMessage(error, "");
}

/**
 * Shape used by `dedupePrSummaries`. Both Azure and GitHub PR summaries
 * satisfy this — we type-parameterise so the helper returns the input shape.
 */
export interface PrSummaryDedupShape {
  profileId?: string;
  orgUrl?: string;
  // GitHub summaries key their host as `hostUrl` instead of `orgUrl`, and
  // identify a repository by `fullName` rather than a numeric `id` — both
  // are accepted as fallbacks so the same helper works for either provider.
  hostUrl?: string;
  repository?: { id?: string; fullName?: string };
  pullRequest?: { id?: string | number };
  hasAttention?: boolean;
  role?: string;
  lastActivityAt?: string | null;
  prKey?: string;
}

/**
 * Collapse PR summaries that point at the same canonical PR but came from
 * different connections. Triggered when the user has multiple connections
 * with access to the same Azure DevOps / GitHub org — without dedup, each
 * connection's poll appends its own copy and the inbox shows the same PR
 * N times.
 *
 * Connections in the same profile share a key of host, repository and PR.
 * The same PR can have a different role and checkout in another profile. When
 * duplicates collide, we keep the entry with the strongest signal so the
 * surviving row is the most useful one for the user:
 *   1. `hasAttention === true` wins (something needs the user's action)
 *   2. role rank: reviewer > author > other > unknown
 *   3. fresher `lastActivityAt` wins
 *
 * Entries we can't form a canonical key for (missing repo / PR id) are
 * kept under a synthetic key so they never get silently dropped.
 */
export function dedupePrSummaries<T extends PrSummaryDedupShape>(summaries: T[]): T[] {
  const byKey = new Map<string, T>();
  for (const summary of summaries) {
    const orgUrl = summary.orgUrl || summary.hostUrl || "";
    const repoId = summary.repository?.id || summary.repository?.fullName || "";
    const prId = summary.pullRequest?.id != null ? String(summary.pullRequest.id) : "";
    if (!repoId || !prId) {
      byKey.set(`__nokey__${summary.prKey || byKey.size}`, summary);
      continue;
    }
    const key = JSON.stringify([summary.profileId || "default", orgUrl, repoId, prId]);
    const existing = byKey.get(key);
    if (!existing || comparePrSummariesForDedup(summary, existing) > 0) {
      byKey.set(key, summary);
    }
  }
  return Array.from(byKey.values());
}

function comparePrSummariesForDedup(a: PrSummaryDedupShape, b: PrSummaryDedupShape): number {
  if (!!a.hasAttention !== !!b.hasAttention) return a.hasAttention ? 1 : -1;
  const rank = (r?: string): number => (r === "reviewer" ? 3 : r === "author" ? 2 : r === "other" ? 1 : 0);
  const diff = rank(a.role) - rank(b.role);
  if (diff !== 0) return diff;
  const ta = a.lastActivityAt ? Date.parse(a.lastActivityAt) : 0;
  const tb = b.lastActivityAt ? Date.parse(b.lastActivityAt) : 0;
  return ta - tb;
}

/**
 * Shape used by `buildInboxViews`. Both Azure and GitHub PR summaries
 * satisfy this (both carry `role`/`hasAttention`/`lastActivityAt`, typed
 * loosely as `unknown` here so either provider's stricter summary type —
 * or a plain `Record<string, unknown>` — is accepted without a cast).
 */
export interface InboxSortableSummary {
  role?: unknown;
  hasAttention?: unknown;
  lastActivityAt?: unknown;
  /** Azure only: a reviewer whose review is covered by a colleague or who declined is not asked again. */
  myReviewStatus?: unknown;
}

export interface InboxViews<T> {
  needsMyReview: T[];
  myPullRequests: T[];
  recentlyUpdated: T[];
  needsAttention: T[];
}

function byAttentionThenRecency(a: InboxSortableSummary, b: InboxSortableSummary): number {
  if (Boolean(a.hasAttention) !== Boolean(b.hasAttention)) {
    return Number(b.hasAttention) - Number(a.hasAttention);
  }
  return parseDate(b.lastActivityAt) - parseDate(a.lastActivityAt);
}

/**
 * Build the four inbox views (needsMyReview / myPullRequests / recentlyUpdated
 * / needsAttention) from a list of already-deduped PR summaries.
 *
 * Shared by AzureDevOpsManager.sync() and GitHubManager.sync() — the
 * grouping/sort rules are byte-identical between providers; only the
 * summary shape's field values differ.
 */
export function buildInboxViews<T extends InboxSortableSummary>(summaries: T[]): InboxViews<T> {
  return {
    needsMyReview: summaries
      .filter(
        (summary) =>
          summary.role === "reviewer" && summary.myReviewStatus !== "covered" && summary.myReviewStatus !== "declined",
      )
      .sort(byAttentionThenRecency),
    myPullRequests: summaries.filter((summary) => summary.role === "author").sort(byAttentionThenRecency),
    recentlyUpdated: summaries.slice().sort((a, b) => parseDate(b.lastActivityAt) - parseDate(a.lastActivityAt)),
    needsAttention: summaries
      .filter((summary) => Boolean(summary.hasAttention))
      .sort((a, b) => parseDate(b.lastActivityAt) - parseDate(a.lastActivityAt)),
  };
}

export function formatReviewWorkspaceError(error: unknown, reviewRoot: string, providerLabel = "connection"): string {
  const text = extractErrorText(error);
  if (!text) return "";

  if (/filename too long|unable to create file|could not reset index file to revision 'HEAD'/i.test(text)) {
    const example = process.platform === "win32" ? "C:\\pr" : "~/pr";
    return [
      "Review workspace could not be created because some checkout paths are too long.",
      `Current review root: ${reviewRoot}`,
      `Use a much shorter Review root in the ${providerLabel} settings, for example ${example}, then try Review again.`,
    ].join("\n");
  }

  if (/empty string is not a valid path/i.test(text)) {
    return [
      "Review workspace could not be created because the checkout path was empty.",
      `Check the ${providerLabel} Review root and retry.`,
    ].join("\n");
  }

  return "";
}

/** What an older client (or a stale web tab) sees when it drives a GitLab review through its Azure / GitHub routes. */
export const GITLAB_UNKNOWN_TO_CLIENT_MESSAGE = "Tento klient nezná GitLab, aktualizuj ho";

/**
 * Entry guard of every Azure DevOps / GitHub per-PR mutation (plan §6.2).
 *
 * A renderer built before GitLab only knows `azure-devops | github`, so a GitLab review workspace would be
 * treated as Azure and sent to `/api/azure/*` with a GitLab prKey. Refuse it here, before any lookup or write,
 * with an actionable error instead of a "connection not found" somewhere deep.
 *
 * Two checks, because the managers do not see the whole state:
 *  - with `state` (handlers): the prKey's connection must not belong to another provider's connections;
 *  - always (managers too): the prKey shape. A GitLab key is `connectionId:<numeric projectId>:<iid>`, whereas an
 *    Azure key carries a GUID repository id and a GitHub key carries `owner/repo`, so an all-digit middle part is
 *    never one of theirs.
 * A prKey that matches no known connection is left to the caller's own "not found" error.
 */
export function assertPrKeyBelongsToProvider(
  provider: ReviewProviderId,
  prKey: unknown,
  state?: { settings?: { integrations?: object } } | null,
): void {
  if (typeof prKey !== "string" || !prKey) return;
  const integrations = state?.settings?.integrations;
  if (integrations) {
    const connectionsByKey = integrations as Record<string, { connections?: Array<{ id?: unknown }> } | undefined>;
    for (const other of REVIEW_PROVIDER_IDS) {
      if (other === provider) continue;
      // eslint-disable-next-line security/detect-object-injection -- keys come from the registry
      const connections = connectionsByKey[REVIEW_PROVIDERS[other].settingsKey]?.connections ?? [];
      if (
        connections.some((connection) => typeof connection?.id === "string" && prKey.startsWith(`${connection.id}:`))
      ) {
        if (other === "gitlab") throw new Error(GITLAB_UNKNOWN_TO_CLIENT_MESSAGE);
        throw new Error(
          `Pull request ${prKey} belongs to ${REVIEW_PROVIDERS[other].label}, not ${REVIEW_PROVIDERS[provider].label}.`,
        );
      }
    }
  }
  if (provider !== "gitlab") {
    const parts = prKey.split(":");
    if (parts.length >= 3 && /^\d+$/u.test(parts[parts.length - 2])) throw new Error(GITLAB_UNKNOWN_TO_CLIENT_MESSAGE);
  }
}
