/**
 * Central registry of review providers (pull / merge request hosts).
 *
 * Azure DevOps uses different names for its workspace kind, provider id and settings key.
 * GitHub, GitLab and Gitea use the same name across these surfaces. Adding a
 * provider to a union type does not find the many "if it is not GitHub it is Azure" sites, so:
 *
 * - A per-provider FACT (a label, a noun, an id prefix, a directory, a payload field name, a capability) is a
 *   typed field of {@link ReviewProviderInfo}, read from {@link REVIEW_PROVIDERS}. Prefer a capability flag
 *   over a provider-id check. A new provider fills in one entry and the compiler demands every field.
 * - Genuinely different BEHAVIOUR (different API calls or components) is an exhaustive
 *   `Record<ReviewProviderId, …>` or a `switch` that ends in {@link assertNever}, so a new id fails typecheck
 *   at that site. Never an `else` / `default` that returns Azure.
 * - Legacy and unknown input is normalised with the `providerFrom…` helpers, which return `null` for a value
 *   they do not know. Fail closed on `null` (error state, refusal); never fall back to Azure.
 *
 * `review-providers.source-shape.test.ts` ratchets the old patterns (ternaries and chains on a provider
 * comparison or flag, "everything but github and gitlab is Azure" checks) down; it only ever goes down.
 */

export const REVIEW_PROVIDER_IDS = ["azure-devops", "github", "gitlab", "gitea"] as const;
export type ReviewProviderId = (typeof REVIEW_PROVIDER_IDS)[number];

/** Workspace kinds of the provider inbox workspaces (`azure` is the legacy name of Azure DevOps). */
export const REVIEW_WORKSPACE_KINDS = ["azure", "github", "gitlab", "gitea"] as const;
export type ReviewWorkspaceKind = (typeof REVIEW_WORKSPACE_KINDS)[number];

/** Keys under `settings.integrations` and the keys of `StatePayload` / `RemoteStateV2`. */
export const REVIEW_SETTINGS_KEYS = ["azureDevops", "github", "gitlab", "gitea"] as const;
export type ReviewSettingsKey = (typeof REVIEW_SETTINGS_KEYS)[number];

export type ReviewCredentialSystem = ReviewWorkspaceKind;

export interface ReviewProviderInfo {
  id: ReviewProviderId;
  workspaceKind: ReviewWorkspaceKind;
  settingsKey: ReviewSettingsKey;
  payloadKey: ReviewSettingsKey;
  credentialSystem: ReviewCredentialSystem;
  label: string;
  shortLabel: string;
  /** What the provider calls a change request, singular, lower-case. */
  prNoun: string;
  prNounShort: string;
  /** What the provider calls a repository: GitLab has projects. Lower-case. */
  repoNoun: "repository" | "project";
  /** Sigil before a PR number: `#12` for a pull request, `!12` for a GitLab merge request. */
  prIdPrefix: "#" | "!";
  /** Directory under the connection's review root: `<root>/<reviewRootDir>`; also the default-root suffix. */
  reviewRootDir: string;
  /** Names the terminal states in prose ("completed or abandoned"). */
  closedStatesLabel: string;
  /** How a repository's display path joins its parts: `Project / repo` (Azure) or `owner/repo`. */
  repoPathSeparator: " / " | "/";
  /** Whether repository filters compare names exactly. */
  repoPathCaseSensitive: boolean;
  /** Where a `fullName` splits into owner and name: Azure keeps them apart, GitHub splits at the first slash, GitLab (nested groups) at the last. */
  repoOwnerSplit: "none" | "first-slash" | "last-slash";
  /** Field of the PR summary that holds the browser URL (Azure DevOps keeps it in `url`). */
  prWebUrlField: "url" | "webUrl";
  /** Field of the PR payload that holds the lifecycle state (`status` for Azure DevOps). */
  prStateField: "status" | "state";
  /** Field of the PR payload that holds the source head commit. */
  headShaField: "sourceCommitId" | "headSha";
  /** Clients built before this provider existed know it (they route its reviews through Azure / GitHub paths); false means they must be refused. */
  knownToLegacyClients: boolean;
  /** Basic-auth user git sends when the connection names none. */
  gitFallbackLogin: string;
  /** The git login falls back to the signed-in web user before `gitFallbackLogin` (not for GitLab, which takes any non-empty user). */
  gitLoginFromCurrentUser: boolean;
  /** Plugin badge text. */
  icon: string;
  color: string;
  inboxResourceKey: string;
  /** Prefix of the per-PR remote resource key (`<prefix><prKey>`). */
  prResourcePrefix: string;
  /** Prefix of the inbox view id (`<prefix><workspaceId>`). */
  viewPrefix: string;
  /** Prefix of the HTTP routes / IPC channels (`/api/<prefix>/…`, `<prefix>:…`). */
  routePrefix: string;
  /** The provider's terminal PR states, mapped to the automation event they raise. */
  terminalStates: Readonly<Record<string, "pr-merged" | "pr-closed">>;
  /** What the provider's inbox pane offers (read by `InboxPane.vue`). */
  capabilities: {
    hasAuthorFilter: boolean;
    /** The inbox supports a text filter and saves filter combinations. */
    hasSavedInboxViews: boolean;
    /** The inbox itself has a Pipelines tab (Azure DevOps' pipeline catalogue); GitHub/GitLab pipelines live in the PR detail. */
    hasPipelinesTab: boolean;
    /** A project-scoped CI/CD catalogue tab (GitLab). */
    hasProjectPipelinesTab: boolean;
    /** "Needs attention" is grouped by why (role / reason); it is also the default tab. */
    hasAttentionBuckets: boolean;
    /** Repositories sit below a project (Azure DevOps): pickers have a project step first. */
    hasProjectLevel: boolean;
    /** The PR payload carries a count of unresolved threads; without it the row shows none. */
    hasOpenThreadCount: boolean;
    /** The repository / project picker asks the server to search (the list is too large to read whole). */
    hasServerRepoSearch: boolean;
    /** The inbox workspace offers "delete closed PR workspaces" (needs a backend adapter for the provider). */
    hasClosedPrCleanup: boolean;
    /** The inbox has a "Waiting on me" tab (PRs where the user's review or reply is pending). */
    hasWaitingOnMe: boolean;
  };
}

export const REVIEW_PROVIDERS: Record<ReviewProviderId, ReviewProviderInfo> = {
  "azure-devops": {
    id: "azure-devops",
    workspaceKind: "azure",
    settingsKey: "azureDevops",
    payloadKey: "azureDevops",
    credentialSystem: "azure",
    label: "Azure DevOps",
    shortLabel: "Azure",
    prNoun: "pull request",
    prNounShort: "PR",
    repoNoun: "repository",
    prIdPrefix: "#",
    reviewRootDir: "azure-pr",
    closedStatesLabel: "completed or abandoned",
    repoPathSeparator: " / ",
    repoPathCaseSensitive: true,
    repoOwnerSplit: "none",
    prWebUrlField: "url",
    prStateField: "status",
    headShaField: "sourceCommitId",
    gitFallbackLogin: "x-access-token",
    knownToLegacyClients: true,
    gitLoginFromCurrentUser: true,
    icon: "AZ",
    color: "#0078d4",
    inboxResourceKey: "azure-inbox",
    prResourcePrefix: "azure-pr:",
    viewPrefix: "azure:",
    routePrefix: "azure",
    terminalStates: { completed: "pr-merged", abandoned: "pr-closed" },
    capabilities: {
      hasAuthorFilter: true,
      hasSavedInboxViews: false,
      hasPipelinesTab: true,
      hasProjectPipelinesTab: false,
      hasAttentionBuckets: true,
      hasProjectLevel: true,
      hasOpenThreadCount: true,
      hasServerRepoSearch: false,
      hasClosedPrCleanup: true,
      hasWaitingOnMe: true,
    },
  },
  github: {
    id: "github",
    workspaceKind: "github",
    settingsKey: "github",
    payloadKey: "github",
    credentialSystem: "github",
    label: "GitHub",
    shortLabel: "GitHub",
    prNoun: "pull request",
    prNounShort: "PR",
    repoNoun: "repository",
    prIdPrefix: "#",
    reviewRootDir: "github-pr",
    closedStatesLabel: "merged or closed",
    repoPathSeparator: "/",
    repoPathCaseSensitive: false,
    repoOwnerSplit: "first-slash",
    prWebUrlField: "webUrl",
    prStateField: "state",
    headShaField: "headSha",
    gitFallbackLogin: "x-access-token",
    knownToLegacyClients: true,
    gitLoginFromCurrentUser: true,
    icon: "GH",
    color: "#238636",
    inboxResourceKey: "github-inbox",
    prResourcePrefix: "github-pr:",
    viewPrefix: "github:",
    routePrefix: "github",
    terminalStates: { merged: "pr-merged", closed: "pr-closed" },
    capabilities: {
      hasAuthorFilter: false,
      hasSavedInboxViews: true,
      hasPipelinesTab: false,
      hasProjectPipelinesTab: false,
      hasAttentionBuckets: false,
      hasProjectLevel: false,
      hasOpenThreadCount: false,
      hasServerRepoSearch: false,
      hasClosedPrCleanup: false,
      hasWaitingOnMe: true,
    },
  },
  gitlab: {
    id: "gitlab",
    workspaceKind: "gitlab",
    settingsKey: "gitlab",
    payloadKey: "gitlab",
    credentialSystem: "gitlab",
    label: "GitLab",
    shortLabel: "GitLab",
    prNoun: "merge request",
    prNounShort: "MR",
    repoNoun: "project",
    prIdPrefix: "!",
    reviewRootDir: "gitlab-mr",
    closedStatesLabel: "merged or closed",
    repoPathSeparator: "/",
    repoPathCaseSensitive: false,
    repoOwnerSplit: "last-slash",
    prWebUrlField: "webUrl",
    prStateField: "state",
    headShaField: "headSha",
    gitFallbackLogin: "oauth2",
    knownToLegacyClients: false,
    gitLoginFromCurrentUser: false,
    icon: "GL",
    color: "#FC6D26",
    inboxResourceKey: "gitlab-inbox",
    prResourcePrefix: "gitlab-pr:",
    viewPrefix: "gitlab:",
    routePrefix: "gitlab",
    terminalStates: { merged: "pr-merged", closed: "pr-closed" },
    capabilities: {
      hasAuthorFilter: true,
      hasSavedInboxViews: false,
      hasPipelinesTab: false,
      hasProjectPipelinesTab: true,
      hasAttentionBuckets: true,
      hasProjectLevel: false,
      hasOpenThreadCount: true,
      hasServerRepoSearch: true,
      hasClosedPrCleanup: true,
      hasWaitingOnMe: true,
    },
  },
  gitea: {
    id: "gitea",
    workspaceKind: "gitea",
    settingsKey: "gitea",
    payloadKey: "gitea",
    credentialSystem: "gitea",
    label: "Gitea",
    shortLabel: "Gitea",
    prNoun: "pull request",
    prNounShort: "PR",
    repoNoun: "repository",
    prIdPrefix: "#",
    reviewRootDir: "gitea-pr",
    repoPathCaseSensitive: false,
    closedStatesLabel: "merged or closed",
    repoPathSeparator: "/",
    repoOwnerSplit: "first-slash",
    prWebUrlField: "webUrl",
    prStateField: "state",
    headShaField: "headSha",
    gitFallbackLogin: "git",
    knownToLegacyClients: false,
    gitLoginFromCurrentUser: true,
    icon: "GT",
    color: "#609926",
    inboxResourceKey: "gitea-inbox",
    prResourcePrefix: "gitea-pr:",
    viewPrefix: "gitea:",
    routePrefix: "gitea",
    terminalStates: { merged: "pr-merged", closed: "pr-closed" },
    capabilities: {
      hasAuthorFilter: true,
      hasSavedInboxViews: true,
      hasPipelinesTab: false,
      hasProjectPipelinesTab: false,
      hasAttentionBuckets: false,
      hasProjectLevel: false,
      hasOpenThreadCount: true,
      hasServerRepoSearch: false,
      hasClosedPrCleanup: true,
      hasWaitingOnMe: true,
    },
  },
};

export function isReviewProviderId(value: unknown): value is ReviewProviderId {
  return typeof value === "string" && (REVIEW_PROVIDER_IDS as readonly string[]).includes(value);
}

/** Registry entry for a known provider id; `null` for anything else (never Azure). */
export function reviewProviderInfo(value: unknown): ReviewProviderInfo | null {
  // eslint-disable-next-line security/detect-object-injection -- guarded by isReviewProviderId
  return isReviewProviderId(value) ? REVIEW_PROVIDERS[value] : null;
}

/** Like {@link reviewProviderInfo} but throws for an unknown provider so a bad value is an error, not a silent Azure. */
export function requireReviewProvider(value: unknown): ReviewProviderInfo {
  const info = reviewProviderInfo(value);
  if (!info) throw new Error(`Unknown review provider: ${String(value)}`);
  return info;
}

export function providerFromWorkspaceKind(kind: unknown): ReviewProviderId | null {
  return REVIEW_PROVIDER_IDS.find((id) => REVIEW_PROVIDERS[id].workspaceKind === kind) ?? null;
}

export function providerFromSettingsKey(key: unknown): ReviewProviderId | null {
  return REVIEW_PROVIDER_IDS.find((id) => REVIEW_PROVIDERS[id].settingsKey === key) ?? null;
}

export function providerFromCredentialSystem(system: unknown): ReviewProviderId | null {
  return REVIEW_PROVIDER_IDS.find((id) => REVIEW_PROVIDERS[id].credentialSystem === system) ?? null;
}

/** Provider of a remote resource key (`azure-pr:<prKey>`, `github-inbox`, …). */
export function providerFromResourceKey(key: unknown): ReviewProviderId | null {
  if (typeof key !== "string") return null;
  return (
    REVIEW_PROVIDER_IDS.find(
      (id) => REVIEW_PROVIDERS[id].inboxResourceKey === key || key.startsWith(REVIEW_PROVIDERS[id].prResourcePrefix),
    ) ?? null
  );
}

/** Provider of a `<prefix>:<workspaceId>` inbox view id. */
export function providerFromViewId(viewId: unknown): ReviewProviderId | null {
  if (typeof viewId !== "string") return null;
  return REVIEW_PROVIDER_IDS.find((id) => viewId.startsWith(REVIEW_PROVIDERS[id].viewPrefix)) ?? null;
}

/** Alias kept for the plan's naming: a PR-key prefix is the resource prefix without the trailing key. */
export function providerFromPrKeyPrefix(prefix: unknown): ReviewProviderId | null {
  return providerFromResourceKey(typeof prefix === "string" ? `${prefix}x` : prefix);
}

/** The provider inbox workspace kinds (`azure`, `github`, `gitlab`). */
export function isProviderInboxKind(kind: unknown): kind is ReviewWorkspaceKind {
  return providerFromWorkspaceKind(kind) !== null;
}

export function assertNever(value: never, message = "Unhandled review provider"): never {
  throw new Error(`${message}: ${String(value)}`);
}
