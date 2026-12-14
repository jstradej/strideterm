import { z } from "zod";
import { REVIEW_PROVIDERS, REVIEW_WORKSPACE_KINDS } from "../../electron/shared/review-providers.js";

export const reviewAttentionProviders = Object.values(REVIEW_PROVIDERS).filter(
  (provider) => provider.capabilities.hasWaitingOnMe,
);
const reviewAttentionProvider = z.enum(REVIEW_WORKSPACE_KINDS);
export type ReviewAttentionProvider = z.infer<typeof reviewAttentionProvider>;
export const reviewAttentionReason = z.enum(["review", "checks", "discussion", "draft"]);
export type ReviewAttentionReason = z.infer<typeof reviewAttentionReason>;

export const reviewAttentionFiltersSchema = z.object({
  provider: z.union([z.literal(""), reviewAttentionProvider]).default(""),
  account: z.string().max(512).default(""),
  repository: z.string().max(1024).default(""),
  reason: z.union([z.literal(""), reviewAttentionReason]).default(""),
});
export type ReviewAttentionFilters = z.infer<typeof reviewAttentionFiltersSchema>;

const connectionSchema = z.object({
  id: z.string().min(1),
  profileId: z.string().nullish(),
  enabled: z.boolean().optional(),
  label: z.string().optional(),
  hostUrl: z.string().optional(),
  orgUrl: z.string().optional(),
  currentUserLogin: z.string().optional(),
  login: z.string().optional(),
  status: z.string().optional(),
  inboxDeferred: z.number().optional(),
  inboxSearchPartial: z.boolean().optional(),
  partial: z.boolean().optional(),
});
const entrySchema = z.object({
  prKey: z.string().min(1),
  connectionId: z.string().min(1),
  profileId: z.string().nullish(),
  pullRequest: z.object({
    id: z.union([z.number(), z.string()]),
    nodeId: z.string().min(1).max(500).optional().catch(undefined),
    restId: z.number().int().positive().optional().catch(undefined),
    title: z.string().min(1),
    state: z.string().optional(),
    status: z.string().optional(),
    webUrl: z.string().optional(),
    draft: z.boolean().optional(),
  }),
  repository: z.object({ id: z.string().optional(), fullName: z.string().optional(), name: z.string().optional() }),
  project: z.object({ name: z.string() }).optional(),
  reviewWorkspaceId: z.string().nullish(),
  existingWorkspaceId: z.string().nullish(),
  lastActivityAt: z.string().nullish(),
  lastRemoteActivityAt: z.string().nullish(),
  newCommentsCount: z.number().optional(),
  checks: z.object({ failedCount: z.number().optional() }).nullish(),
  role: z.string().optional(),
  myReviewStatus: z.string().optional(),
  reviewerSummary: z.object({ myIsRequested: z.boolean().optional() }).nullish(),
});
const providerSchema = z.object({
  connections: z.array(z.unknown()).default([]),
  inbox: z
    .object({
      recentlyUpdated: z.array(z.unknown()).default([]),
      needsMyReview: z.array(z.unknown()).default([]),
      myPullRequests: z.array(z.unknown()).default([]),
      needsAttention: z.array(z.unknown()).default([]),
    })
    .optional(),
});
const draftSchema = z.object({
  draftCount: z.number().optional(),
  drafts: z.array(z.object({ status: z.string().optional() })).optional(),
});

export interface ReviewAttentionRow {
  key: string;
  provider: ReviewAttentionProvider;
  prKey: string;
  number: string;
  title: string;
  accountKey: string;
  accountLabel: string;
  scopeLabel: string;
  repositoryKey: string;
  repositoryLabel: string;
  workspaceId: string;
  expectedNodeId?: string;
  expectedRestId?: number;
  activityAt?: string;
  webUrl?: string;
  stale: boolean;
  partial: boolean;
  reasons: ReviewAttentionReason[];
}

type AttentionConnection = z.infer<typeof connectionSchema>;
type AttentionEntry = z.infer<typeof entrySchema>;

/** Per-provider reading of a connection and an inbox entry. Exhaustive, so a new provider fails typecheck here. */
interface AttentionAdapter {
  scopeUrl(connection: AttentionConnection): string;
  repositoryLabel(pr: AttentionEntry): string | undefined;
  state(pr: AttentionEntry): string | undefined;
  reviewRequested(pr: AttentionEntry): boolean | undefined;
  login(connection: AttentionConnection): string | undefined;
  /** Open PRs carry the identity the review pane pins its diff to. */
  pinsRevision: boolean;
}

const ATTENTION_ADAPTERS: Record<ReviewAttentionProvider, AttentionAdapter> = {
  github: {
    scopeUrl: (connection) => connection.hostUrl || "https://github.com",
    repositoryLabel: (pr) => pr.repository.fullName,
    state: (pr) => pr.pullRequest.state,
    reviewRequested: (pr) => pr.reviewerSummary?.myIsRequested,
    login: (connection) => connection.currentUserLogin,
    pinsRevision: true,
  },
  gitea: {
    scopeUrl: (connection) => connection.hostUrl || "",
    repositoryLabel: (pr) => pr.repository.fullName,
    state: (pr) => pr.pullRequest.state,
    reviewRequested: (pr) => pr.reviewerSummary?.myIsRequested,
    login: (connection) => connection.currentUserLogin,
    pinsRevision: true,
  },
  azure: {
    scopeUrl: (connection) => connection.orgUrl || "",
    repositoryLabel: (pr) => [pr.project?.name, pr.repository.name].filter(Boolean).join("/"),
    state: (pr) => pr.pullRequest.status,
    reviewRequested: (pr) => pr.myReviewStatus === "pending",
    login: (connection) => connection.login,
    pinsRevision: false,
  },
  gitlab: {
    scopeUrl: (connection) => connection.hostUrl ?? "https://gitlab.com",
    repositoryLabel: (pr) => pr.repository.fullName,
    state: (pr) => pr.pullRequest.state,
    reviewRequested: (pr) => !pr.pullRequest.draft && pr.reviewerSummary?.myIsRequested === true,
    login: (connection) => connection.currentUserLogin,
    pinsRevision: false,
  },
};

function repositoryScope(provider: ReviewAttentionProvider, connection: AttentionConnection): URL | undefined {
  try {
    const url = new URL(ATTENTION_ADAPTERS[provider].scopeUrl(connection));
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    return url;
  } catch {
    return undefined;
  }
}

function reviewWebUrl(scope: URL, value?: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const scopePath = scope.pathname.replace(/\/+$/, "").toLowerCase();
    if (
      url.protocol === scope.protocol &&
      url.origin === scope.origin &&
      !url.username &&
      !url.password &&
      url.pathname.toLowerCase().startsWith(`${scopePath}/`)
    ) {
      return url.href;
    }
  } catch {
    // Older or malformed snapshots can still open review through the runtime.
  }
  return undefined;
}

function time(value?: string): number {
  return value ? Date.parse(value) || 0 : 0;
}

export function projectReviewAttention(
  providers: Partial<Record<ReviewAttentionProvider, unknown>>,
  profileId: string,
  draftSummary: (prKey: string) => unknown,
): ReviewAttentionRow[] {
  if (!profileId) return [];
  const rows: ReviewAttentionRow[] = [];
  const seen = new Set<string>();
  for (const { workspaceKind: provider } of reviewAttentionProviders) {
    const parsed = providerSchema.safeParse(providers[provider]);
    if (!parsed.success || !parsed.data.inbox) continue;
    const { inbox } = parsed.data;
    const connections = new Map<string, z.infer<typeof connectionSchema>>();
    for (const value of parsed.data.connections) {
      const connection = connectionSchema.safeParse(value);
      if (
        connection.success &&
        (connection.data.profileId || "default") === profileId &&
        connection.data.enabled !== false
      ) {
        connections.set(connection.data.id, connection.data);
      }
    }
    for (const value of [
      ...inbox.recentlyUpdated,
      ...inbox.needsMyReview,
      ...inbox.myPullRequests,
      ...inbox.needsAttention,
    ]) {
      const item = entrySchema.safeParse(value);
      if (!item.success || (item.data.profileId && item.data.profileId !== profileId)) continue;
      const pr = item.data;
      const connection = connections.get(pr.connectionId);
      if (!connection) continue;
      const scopeUrl = repositoryScope(provider, connection);
      const adapter = ATTENTION_ADAPTERS[provider];
      const repositoryLabel = adapter.repositoryLabel(pr);
      const number = String(pr.pullRequest.id);
      if (!scopeUrl || !repositoryLabel || !/^[1-9]\d*$/.test(number)) continue;
      const state = adapter.state(pr);
      if (state && state !== "open" && state !== "active") continue;

      const scope = (scopeUrl.origin + scopeUrl.pathname.replace(/\/+$/, "")).toLowerCase();
      const repositoryKey = JSON.stringify([provider, scope, pr.repository.id || repositoryLabel.toLowerCase()]);
      const accountKey = JSON.stringify([provider, scope, connection.id]);
      const key = JSON.stringify([accountKey, repositoryKey, number]);
      if (seen.has(key)) continue;
      seen.add(key);
      const reasons: ReviewAttentionReason[] = [];
      if (pr.role === "reviewer" && adapter.reviewRequested(pr)) reasons.push("review");
      if (pr.role === "author" && (pr.checks?.failedCount ?? 0) > 0) reasons.push("checks");
      if ((pr.newCommentsCount ?? 0) > 0) reasons.push("discussion");
      const drafts = draftSchema.safeParse(draftSummary(pr.prKey));
      if (
        drafts.success &&
        ((drafts.data.draftCount ?? 0) > 0 || drafts.data.drafts?.some((draft) => draft.status === "draft"))
      ) {
        reasons.push("draft");
      }
      if (!reasons.length) continue;
      const login = adapter.login(connection);
      const activityAt = [pr.lastActivityAt, pr.lastRemoteActivityAt].find((date): date is string =>
        Boolean(date && time(date)),
      );
      const scopeLabel = scope.replace(/^https?:\/\//, "");
      rows.push({
        key,
        provider,
        prKey: pr.prKey,
        number,
        title: pr.pullRequest.title,
        accountKey,
        accountLabel: [connection.label || connection.id, login, scopeLabel].filter(Boolean).join(" · "),
        scopeLabel,
        repositoryKey,
        repositoryLabel,
        workspaceId: pr.reviewWorkspaceId || pr.existingWorkspaceId || "",
        ...(adapter.pinsRevision &&
          state === "open" && {
            ...(pr.pullRequest.nodeId && { expectedNodeId: pr.pullRequest.nodeId }),
            ...(pr.pullRequest.restId !== undefined && { expectedRestId: pr.pullRequest.restId }),
          }),
        activityAt,
        webUrl: reviewWebUrl(scopeUrl, pr.pullRequest.webUrl),
        stale: connection.status === "error",
        partial:
          connection.partial === true || connection.inboxSearchPartial === true || (connection.inboxDeferred ?? 0) > 0,
        reasons,
      });
    }
  }
  return rows.sort((a, b) => time(b.activityAt) - time(a.activityAt) || a.title.localeCompare(b.title));
}
