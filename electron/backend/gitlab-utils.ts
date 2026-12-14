/// <reference types="node" />
import os from "node:os";
import path from "node:path";
import type {
  GitLabMergeReadiness,
  GitLabMergeReadinessState,
  GitLabPrKey,
  GitLabReviewerRef,
} from "../shared/gitlab-types.js";
import { GITLAB_MIN_SUPPORTED_VERSION } from "../shared/gitlab-types.js";
import type { GitLabConnection, GitLabConnectionCapabilities } from "../shared/types/state.js";
import { GITLAB_DEFAULT_HOST_URL, parseGitLabHostUrl } from "../shared/gitlab-host.js";
import { REVIEW_PROVIDERS } from "../shared/review-providers.js";

export { encodeAuthHeader, sanitizeGitEnvironment } from "./shared/git-auth-utils.js";

// Re-export shared provider utilities so consumers import one module, like github-utils.
export {
  clone,
  sanitizePathSegment,
  trimTrailingSlash,
  stripRefsPrefix,
  parseDate,
  toIsoOrNull,
  firstNonEmpty,
  normalizeRemoteUrl,
  shortPathKey,
  exists,
  createEmptySnapshot,
  extractErrorText,
  dedupePrSummaries,
  buildInboxViews,
} from "./shared/provider-utils.js";

import {
  trimTrailingSlash,
  normalizeReviewRoot as baseNormalizeReviewRoot,
  formatReviewWorkspaceError as baseFormatReviewWorkspaceError,
} from "./shared/provider-utils.js";

export { GITLAB_DEFAULT_HOST_URL };
export const GITLAB_REVIEW_ICON = REVIEW_PROVIDERS.gitlab.icon;
export const GITLAB_REVIEW_COLOR = REVIEW_PROVIDERS.gitlab.color;

// Resolve lazily so dev instances (STRIDETERM_DATA_DIR / --data-dir) don't default to the prod
// ~/.strideterm dir (same reasoning as github-utils).
export function getDefaultReviewRoot(): string {
  return process.env.STRIDETERM_DATA_DIR
    ? path.join(path.resolve(process.env.STRIDETERM_DATA_DIR), "gitlab-mr")
    : path.join(os.homedir(), ".strideterm", "gitlab-mr");
}

export function normalizeReviewRoot(value: unknown): string {
  return baseNormalizeReviewRoot(value, getDefaultReviewRoot());
}

export function formatReviewWorkspaceError(error: unknown, reviewRoot: string): string {
  return baseFormatReviewWorkspaceError(error, normalizeReviewRoot(reviewRoot), "GitLab connection");
}

// ---------------------------------------------------------------------------
// MR key (plan §2.3)
// ---------------------------------------------------------------------------

/** `connectionId:projectId:iid` — `projectId` is the numeric GitLab project id, never the path. */
export function createPullRequestKey(
  connectionId: string,
  projectId: number | string,
  iid: number | string,
): GitLabPrKey {
  return `${connectionId}:${projectId}:${iid}`;
}

/** Inverse of {@link createPullRequestKey}; takes the LAST two parts, so a colon in the connection id is tolerated. */
export function parseGitLabPrKey(prKey: unknown): { connectionId: string; projectId: number; iid: number } | null {
  if (typeof prKey !== "string") return null;
  const parts = prKey.split(":");
  if (parts.length < 3) return null;
  const iidText = parts[parts.length - 1];
  const projectText = parts[parts.length - 2];
  if (!/^[1-9]\d*$/.test(iidText) || !/^[1-9]\d*$/.test(projectText)) return null;
  const connectionId = parts.slice(0, -2).join(":");
  if (!connectionId) return null;
  return { connectionId, projectId: Number(projectText), iid: Number(iidText) };
}

// ---------------------------------------------------------------------------
// Host / API URL (plan §2.6)
// ---------------------------------------------------------------------------

function parseHttpUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`"${value}" is not a valid GitLab URL.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`GitLab URL must start with https:// or http:// (got "${url.protocol}").`);
  }
  return url;
}

/**
 * `<hostUrl>/api/v4`, keeping the path prefix of a relative-URL installation (`https://host/gitlab` →
 * `https://host/gitlab/api/v4`). Throws on an unparsable host: unlike GitHub there is no silent fallback,
 * because falling back to gitlab.com would send the token to the wrong server.
 */
export function deriveApiBaseUrl(hostUrl: string | null | undefined): string {
  // The one host parser (shared/gitlab-host.ts) so backend and renderer agree; it also refuses credentials/query.
  const parts = parseGitLabHostUrl(trimTrailingSlash(hostUrl || GITLAB_DEFAULT_HOST_URL));
  if (!parts)
    throw new Error(
      `"${String(hostUrl)}" is not a valid GitLab host URL (http(s), no credentials, query or fragment).`,
    );
  return parts.apiBaseUrl;
}

function cleanProjectPath(value: string): string {
  return value
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "");
}

/**
 * Normalises a connection form: `apiBaseUrl` is ALWAYS derived (a supplied one is ignored), a pasted MR /
 * project / group URL is cut to the host and the path before `/-/` becomes a project filter. A path with no
 * `/-/` is a relative-URL prefix (it cannot be told apart from a group), except on gitlab.com or when it ends
 * in `.git`, where it is a project.
 */
export function normalizeConnectionInput(
  input: {
    hostUrl?: string;
    projectFilters?: unknown[];
    sshHost?: string;
    currentUserLogin?: string;
    [key: string]: unknown;
  } = {},
): {
  hostUrl: string;
  apiBaseUrl: string;
  currentUserLogin: string;
  projectFilters: string[];
  sshHost?: string;
  [key: string]: unknown;
} {
  const url = parseHttpUrl(trimTrailingSlash(input.hostUrl || GITLAB_DEFAULT_HOST_URL));
  const projectFilters = Array.isArray(input.projectFilters)
    ? input.projectFilters.map((v) => cleanProjectPath(String(v || ""))).filter(Boolean)
    : [];

  let pathname = trimTrailingSlash(url.pathname);
  const marker = pathname.indexOf("/-/");
  const markerAtEnd = pathname.endsWith("/-");
  let derivedFilter = "";
  if (marker >= 0 || markerAtEnd) {
    derivedFilter = cleanProjectPath(pathname.slice(0, marker >= 0 ? marker : pathname.length - 2));
    pathname = "";
  } else if (pathname && (/\.git$/i.test(pathname) || url.hostname === "gitlab.com")) {
    derivedFilter = cleanProjectPath(pathname);
    pathname = "";
  }
  // Group pages are `/groups/<path>`; the filter is the group path itself.
  derivedFilter = derivedFilter.replace(/^groups\//, "");
  if (derivedFilter && !projectFilters.includes(derivedFilter)) projectFilters.push(derivedFilter);

  const hostUrl = `${url.origin}${pathname}`;
  const sshHost = typeof input.sshHost === "string" ? input.sshHost.trim().replace(/^[a-z+]+:\/\//i, "") : "";
  const normalized: ReturnType<typeof normalizeConnectionInput> = {
    ...input,
    hostUrl,
    apiBaseUrl: deriveApiBaseUrl(hostUrl),
    currentUserLogin: String(input.currentUserLogin || "").trim(),
    projectFilters,
  };
  if (sshHost) normalized.sshHost = sshHost;
  else delete normalized.sshHost;
  return normalized;
}

// ---------------------------------------------------------------------------
// Remotes (plan §5.2)
// ---------------------------------------------------------------------------

export interface GitLabRemote {
  host: string;
  /** `group/sub/project`, no `.git`, no relative-URL prefix. */
  path: string;
  protocol: "https" | "http" | "ssh";
  port?: number;
}

function splitProjectPath(raw: string): string | null {
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {}
  const cleaned = cleanProjectPath(decoded);
  const segments = cleaned.split("/");
  // A project is always `<namespace>/<project>`; a lone segment is a user or group page.
  return segments.length >= 2 && segments.every(Boolean) ? segments.join("/") : null;
}

function hostOf(value: string | undefined): string {
  if (!value) return "";
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `ssh://${value}`).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Parses an HTTPS or SSH remote of a GitLab project. With `connection` the remote must belong to it:
 * the host has to be the connection's host (SSH: also `sshHost`) and an HTTPS remote has to carry the
 * connection's relative-URL prefix. Returns `null` for anything that is not `<namespace>/<project>` or does
 * not match. Credentials embedded in the URL are dropped, never returned.
 */
export function parseGitLabRemote(
  remote: string,
  connection?: Pick<GitLabConnection, "hostUrl" | "sshHost"> | string,
): GitLabRemote | null {
  const value = String(remote || "").trim();
  if (!value) return null;
  const conn = typeof connection === "string" ? { hostUrl: connection, sshHost: undefined } : connection;
  let connectionUrl: URL | null = null;
  if (conn?.hostUrl) {
    try {
      connectionUrl = new URL(trimTrailingSlash(conn.hostUrl));
    } catch {
      return null;
    }
  }

  let result: GitLabRemote;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    const scheme = url.protocol.replace(":", "");
    if (scheme === "https" || scheme === "http") {
      let pathname = url.pathname;
      if (connectionUrl) {
        const prefix = trimTrailingSlash(connectionUrl.pathname);
        if (prefix) {
          if (!pathname.toLowerCase().startsWith(`${prefix.toLowerCase()}/`)) return null;
          pathname = pathname.slice(prefix.length);
        }
      }
      const projectPath = splitProjectPath(pathname);
      if (!projectPath) return null;
      result = {
        host: url.hostname.toLowerCase(),
        path: projectPath,
        protocol: scheme,
        ...(url.port ? { port: Number(url.port) } : {}),
      };
      if (
        connectionUrl &&
        (url.hostname.toLowerCase() !== connectionUrl.hostname.toLowerCase() || url.port !== connectionUrl.port)
      )
        return null;
      return result;
    }
    if (scheme === "ssh") {
      const projectPath = splitProjectPath(url.pathname);
      if (!projectPath) return null;
      result = {
        host: url.hostname.toLowerCase(),
        path: projectPath,
        protocol: "ssh",
        ...(url.port ? { port: Number(url.port) } : {}),
      };
    } else {
      return null;
    }
  } else {
    // scp-like: [user@]host:group/sub/project.git — a one-letter "host" is a Windows drive, not a remote.
    const colon = value.indexOf(":");
    const hostPart = colon > 0 ? value.slice(0, colon).slice(value.lastIndexOf("@", colon) + 1) : "";
    const rest = colon > 0 ? value.slice(colon + 1) : "";
    if (hostPart.length < 2 || /[\s/]/.test(hostPart) || rest.startsWith("//") || /\s/.test(rest)) return null;
    const projectPath = splitProjectPath(rest.replace(/^\/+/, ""));
    if (!projectPath) return null;
    result = { host: hostPart.toLowerCase(), path: projectPath, protocol: "ssh" };
  }

  if (connectionUrl) {
    const allowed = new Set([connectionUrl.hostname.toLowerCase(), hostOf(conn?.sshHost)].filter(Boolean));
    if (!allowed.has(result.host)) return null;
  }
  return result;
}

/** Clone URL of a project from `http_url_to_repo`; falls back to `<web_url>.git`, then to `<hostUrl>/<path>.git`. */
export function buildRepositoryRemoteUrl(
  project: { http_url_to_repo?: string; web_url?: string; path_with_namespace?: string },
  hostUrl?: string,
): string {
  if (project.http_url_to_repo) return project.http_url_to_repo;
  if (project.web_url) return `${trimTrailingSlash(project.web_url)}.git`;
  if (hostUrl && project.path_with_namespace) {
    return `${trimTrailingSlash(hostUrl)}/${project.path_with_namespace}.git`;
  }
  return "";
}

export function buildMergeRequestWebUrl(
  hostUrl: string | null | undefined,
  projectPath: string,
  iid: number | string,
): string {
  const host = trimTrailingSlash(hostUrl || GITLAB_DEFAULT_HOST_URL);
  const encodedPath = cleanProjectPath(projectPath).split("/").map(encodeURIComponent).join("/");
  return `${host}/${encodedPath}/-/merge_requests/${iid}`;
}

// ---------------------------------------------------------------------------
// Status normalisation (plan §5.2)
// ---------------------------------------------------------------------------

const PENDING_MERGE_STATUSES = new Set(["checking", "unchecked", "preparing", "approvals_syncing", "ci_still_running"]);

/** Human text per blocking `detailed_merge_status`. Values from docs.gitlab.com/api/merge_requests (2026-12-07). */
const BLOCKED_MERGE_REASONS: Record<string, string> = {
  ci_must_pass: "The pipeline must succeed",
  commits_status: "Source branch has no commits or they are not mergeable",
  conflict: "Has merge conflicts",
  discussions_not_resolved: "Unresolved discussions block the merge",
  draft_status: "Marked as draft",
  jira_association_missing: "A Jira issue reference is required",
  locked_lfs_files: "Locked LFS files block the merge",
  locked_paths: "Locked paths block the merge",
  merge_request_blocked: "Blocked by another merge request",
  merge_time: "Scheduled to merge later",
  need_rebase: "Needs a rebase",
  not_approved: "Not approved yet",
  not_open: "Merge request is not open",
  requested_changes: "A reviewer requested changes",
  security_policy_pipeline_check: "Waiting for the pipeline a security policy requires",
  security_policy_violations: "Security policy violations block the merge",
  status_checks_must_pass: "Status checks must pass",
  title_regex: "Title does not match the required pattern",
};

const LEGACY_MERGE_STATUS: Record<string, GitLabMergeReadiness> = {
  can_be_merged: { state: "ready" },
  cannot_be_merged: { state: "blocked", reason: "Cannot be merged" },
  cannot_be_merged_recheck: { state: "pending", reason: "Re-checking mergeability" },
  checking: { state: "pending", reason: "Checking mergeability" },
  unchecked: { state: "pending", reason: "Mergeability not checked yet" },
};

/**
 * `detailed_merge_status` → `{ state, reason }`. Unknown values give `unknown` (never `ready`).
 * `legacyMergeStatus` (`merge_status`) is consulted only when the server reports no detailed status.
 */
export function normalizeMergeReadiness(
  detailedMergeStatus: unknown,
  legacyMergeStatus?: unknown,
): GitLabMergeReadiness {
  const status = String(detailedMergeStatus ?? "")
    .trim()
    .toLowerCase();
  if (!status) {
    const legacy = LEGACY_MERGE_STATUS[String(legacyMergeStatus ?? "").toLowerCase()];
    return legacy ? { ...legacy } : { state: "unknown", reason: "The server did not report a merge status" };
  }
  if (status === "mergeable") return { state: "ready" };
  if (PENDING_MERGE_STATUSES.has(status)) {
    return {
      state: "pending",
      reason:
        status === "ci_still_running" ? "The pipeline is still running" : "GitLab is still checking this merge request",
    };
  }
  const reason = Object.prototype.hasOwnProperty.call(BLOCKED_MERGE_REASONS, status)
    ? BLOCKED_MERGE_REASONS[status]
    : "";
  if (reason) return { state: "blocked", reason };
  return { state: "unknown", reason: `Unrecognised merge status "${status}"` };
}

export type GitLabCheckBucket = "success" | "failure" | "pending" | "unknown";
/** Statuses shown apart from pass/fail; they never count as a failure. */
export type GitLabCheckSeparate = "manual" | "skipped" | "canceled" | "allowed-failure";

export interface NormalizedCheckState {
  state: GitLabCheckBucket;
  /** The original GitLab status, always kept. */
  rawStatus: string;
  separate?: GitLabCheckSeparate;
}

/**
 * Maps a GitLab pipeline / job / commit-status value to `reviewPrCheckStateSchema` and keeps the original.
 * `manual`, `skipped`, `canceled` and a failed `allow_failure` job are `unknown` + `separate`, so they are not
 * counted as failures.
 */
export function normalizePipelineState(status: unknown, opts: { allowFailure?: boolean } = {}): NormalizedCheckState {
  const rawStatus = String(status ?? "");
  const value = rawStatus.trim().toLowerCase();
  switch (value) {
    case "success":
    case "success_with_warnings": // not in the pipelines docs; kept in case a server reports it
      return { state: "success", rawStatus };
    case "failed":
      return opts.allowFailure
        ? { state: "unknown", rawStatus, separate: "allowed-failure" }
        : { state: "failure", rawStatus };
    case "running":
    case "pending":
    case "created":
    case "waiting_for_resource":
    case "waiting_for_callback":
    case "preparing":
    case "scheduled":
    case "canceling":
      return { state: "pending", rawStatus };
    case "manual":
      return { state: "unknown", rawStatus, separate: "manual" };
    case "canceled":
    case "cancelled":
      return { state: "unknown", rawStatus, separate: "canceled" };
    case "skipped":
      return { state: "unknown", rawStatus, separate: "skipped" };
    default:
      return { state: "unknown", rawStatus };
  }
}

/** Same mapping for a job; `allowFailure` comes from the job's `allow_failure`. */
export function normalizeJobState(status: unknown, allowFailure = false): NormalizedCheckState {
  return normalizePipelineState(status, { allowFailure });
}

/**
 * GitLab check rows carry no `id` and use `success` / `failure` states, while the automation check tracker (shared with
 * GitHub and Azure DevOps) needs an id and the `succeeded` / `failed` vocabulary. Mirrors the renderer's
 * `normalizeGitLabChecks`: a retried attempt and a pipeline row whose jobs are listed are skipped so one run counts once.
 */
export function normalizeGitLabChecksForAutomation<T extends { checks?: unknown }>(summary: T, incomplete = false): T {
  const checks = summary.checks as { state?: string; items?: Array<Record<string, unknown>> } | undefined;
  const items = checks?.items;
  if (!Array.isArray(items)) return summary;
  const headPipeline = items.find((item) => item?.kind === "pipeline" && !item.retried);
  // The job list can already be green while GitLab is still finishing the pipeline itself.
  const aggregateState =
    checks?.state === "failure" || headPipeline?.state === "failure"
      ? "failure"
      : checks?.state === "pending" || headPipeline?.state === "pending"
        ? "pending"
        : headPipeline && headPipeline.state !== "success"
          ? "unknown"
          : checks?.state;
  const hasJobs = items.some((item) => item?.kind === "job");
  const normalized = items
    .filter((item) => item && !item.retried && !(hasJobs && item.kind === "pipeline"))
    .map((item) => ({
      ...item,
      id: `${item.kind}:${item.projectId ?? ""}:${item.pipelineId ?? ""}:${item.jobId ?? ""}:${item.name}`,
      state: item.state === "success" ? "succeeded" : item.state === "failure" ? "failed" : item.state,
    }));
  return {
    ...summary,
    checks: {
      ...checks,
      ...(aggregateState ? { state: aggregateState } : {}),
      items: normalized,
      ...(incomplete ? { incomplete } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Attention (plan §5.6)
// ---------------------------------------------------------------------------

export type GitLabAttentionKind =
  | "needs-review"
  | "push-after-approval"
  | "changes-requested"
  | "replies-to-me"
  | "pipeline-failed"
  | "conflict"
  | "ready-to-merge";

const ATTENTION_LABELS: Record<GitLabAttentionKind, string> = {
  "needs-review": "needs your review",
  "push-after-approval": "new push after your approval",
  "changes-requested": "changes requested",
  "replies-to-me": "reply to your comment",
  "pipeline-failed": "pipeline failed",
  conflict: "merge conflict",
  "ready-to-merge": "ready to merge",
};

export function gitlabAttentionLabel(kind: GitLabAttentionKind | ""): string {
  return kind ? ATTENTION_LABELS[kind] : "";
}

/** The reasons that raise attention, in priority order; `""` when nothing needs the user. */
export function inferAttentionReason(input: {
  role: string;
  /** The current user's review state from `/reviewers`. */
  myReviewState?: string;
  iApproved?: boolean;
  /** Some reviewer is in `requested_changes`. */
  changesRequested?: boolean;
  /** New non-system notes by others in discussions where the user has a note. */
  newRepliesToMe?: number;
  headPipelineStatus?: string;
  detailedMergeStatus?: string;
  hasConflicts?: boolean;
  /** A draft is not asked for review yet. */
  isDraft?: boolean;
  /** Somebody pushed after the user approved (read from the system notes of the discussions). */
  pushedAfterMyApproval?: boolean;
}): GitLabAttentionKind | "" {
  const isAuthor = input.role === "author";
  if (isAuthor && input.changesRequested) return "changes-requested";
  if ((input.newRepliesToMe ?? 0) > 0) return "replies-to-me";
  if (isAuthor && (input.detailedMergeStatus === "conflict" || input.hasConflicts)) return "conflict";
  if (isAuthor && String(input.headPipelineStatus || "").toLowerCase() === "failed") return "pipeline-failed";
  if (isAuthor && input.detailedMergeStatus === "mergeable") return "ready-to-merge";
  if (input.role === "reviewer" && !input.isDraft) {
    if (input.iApproved) return input.pushedAfterMyApproval ? "push-after-approval" : "";
    const state = String(input.myReviewState || "").toLowerCase();
    if (state === "unreviewed" || state === "re_requested") return "needs-review";
  }
  return "";
}

/** True when this reviewer entry is the user's. */
export function isMyReviewer(
  reviewer: Pick<GitLabReviewerRef, "id" | "username">,
  me: { id?: string; login?: string },
) {
  if (me.id && String(reviewer.id) === String(me.id)) return true;
  return Boolean(me.login) && reviewer.username.toLowerCase() === String(me.login).toLowerCase();
}

// ---------------------------------------------------------------------------
// Versions and capabilities (plan §14)
// ---------------------------------------------------------------------------

/** `17.11.2-ee` → `[17, 11, 2]`; `null` for anything that has no `major.minor`. */
export function parseGitLabVersion(version: unknown): [number, number, number] | null {
  const core = String(version ?? "")
    .trim()
    .replace(/^v/i, "")
    .split(/[-+\s]/)[0];
  const parts = core.split(".");
  if (parts.length < 2 || parts.length > 3 || !parts.every((part) => /^\d+$/.test(part))) return null;
  return [Number(parts[0]), Number(parts[1]), Number(parts[2] ?? 0)];
}

/** Negative / 0 / positive like a comparator; `null` when either side is not a version. */
export function compareGitLabVersions(a: unknown, b: unknown): number | null {
  const left = parseGitLabVersion(a);
  const right = parseGitLabVersion(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

/** False on an unknown version, so callers choose the OLDER path (plan §14). */
export function gitlabVersionAtLeast(version: unknown, minimum: string): boolean {
  const result = compareGitLabVersions(version, minimum);
  return result !== null && result >= 0;
}

/** The oldest server version verified to preserve native line ranges. */
export function gitlabSupportsInlineRanges(version: unknown): boolean {
  return gitlabVersionAtLeast(version, "18.11.15");
}

export function isSupportedGitLabVersion(version: unknown): boolean {
  const result = compareGitLabVersions(version, GITLAB_MIN_SUPPORTED_VERSION);
  // An unreadable version is not a reason to refuse the connection.
  return result === null || result >= 0;
}

/** `auto_merge` from 17.11; `merge_when_pipeline_succeeds` before and on an unknown version. */
export function selectAutoMergeParam(version: unknown): GitLabConnectionCapabilities["autoMergeParam"] {
  return gitlabVersionAtLeast(version, "17.11") ? "auto_merge" : "merge_when_pipeline_succeeds";
}

/** `POST …/cancel_auto_merge` from 19.5; the legacy `cancel_merge_when_pipeline_succeeds` before and on an unknown version. */
export function selectCancelAutoMerge(version: unknown): GitLabConnectionCapabilities["cancelAutoMerge"] {
  return gitlabVersionAtLeast(version, "19.5") ? "cancel_auto_merge" : "legacy";
}

/** Version-gated features the clients branch on. Unknown version → the conservative (older) answer. */
export function gitlabVersionFeatures(version: unknown) {
  return {
    /** `ids` on `draft_notes/bulk_publish` (19.7). */
    bulkPublishIds: gitlabVersionAtLeast(version, "19.7"),
  };
}

/**
 * Connection capabilities from what verification learned. `approvalState` is the result of probing
 * `…/approval_state` (Premium). Request changes needs Premium; on an unknown plan it stays `unknown`.
 */
export function deriveCapabilities(input: {
  version?: string;
  plan?: string;
  approvalState?: GitLabConnectionCapabilities["approvalState"];
}): GitLabConnectionCapabilities {
  const approvalState = input.approvalState ?? "unknown";
  const plan = String(input.plan || "").toLowerCase();
  let requestChanges: GitLabConnectionCapabilities["requestChanges"] = "unknown";
  if (plan === "premium" || plan === "ultimate" || approvalState === "yes") requestChanges = "yes";
  else if (plan === "free") requestChanges = "no";
  return {
    requestChanges,
    autoMergeParam: selectAutoMergeParam(input.version),
    cancelAutoMerge: selectCancelAutoMerge(input.version),
    approvalState,
  };
}

// ---------------------------------------------------------------------------
// Connection snapshot
// ---------------------------------------------------------------------------

export function createConnectionSnapshot(
  connection: Partial<GitLabConnection> & { id: string },
  persistedState: {
    status?: string;
    lastSyncAt?: string | null;
    lastSuccessAt?: string | null;
    lastError?: string;
  } = {},
) {
  const hostUrl = trimTrailingSlash(connection.hostUrl || GITLAB_DEFAULT_HOST_URL);
  let apiBaseUrl = "";
  try {
    apiBaseUrl = deriveApiBaseUrl(hostUrl);
  } catch {
    // A stored host that no longer parses shows up as a connection with no API URL, not as a crash.
  }
  return {
    id: connection.id,
    label: connection.label || connection.id,
    hostUrl,
    // Always derived: a stored apiBaseUrl is never trusted (plan §2.6).
    apiBaseUrl,
    sshHost: connection.sshHost || "",
    currentUserId: connection.currentUserId || "",
    currentUserLogin: connection.currentUserLogin || "",
    currentUserName: connection.currentUserName || "",
    isBot: connection.isBot === true,
    tokenRef: connection.tokenRef || "",
    enabled: connection.enabled !== false,
    // Frontend filters connections per window's profile (see azure-devops-utils).
    profileId: connection.profileId || "default",
    projectFilters: [...(connection.projectFilters || [])],
    pollSeconds: Number(connection.pollSeconds) || 120,
    reviewRoot: normalizeReviewRoot(connection.reviewRoot),
    server: connection.server ? { ...connection.server } : null,
    // Token METADATA only (scopes, expiry). Named `tokenInfo` so no payload ever has a field called `token`.
    tokenInfo: connection.token ? { ...connection.token, scopes: [...connection.token.scopes] } : null,
    capabilities: connection.capabilities ? { ...connection.capabilities } : null,
    status: persistedState.status || "idle",
    lastSyncAt: persistedState.lastSyncAt || null,
    lastSuccessAt: persistedState.lastSuccessAt || null,
    lastError: persistedState.lastError || "",
    /** An inbox list hit the page cap in the last poll: some merge requests are not shown (see `partialReason`). */
    partial: false as boolean,
    partialReason: "",
  };
}

export type { GitLabMergeReadinessState };

// ---------------------------------------------------------------------------
// Job log text (plan §5.10, §10)
// ---------------------------------------------------------------------------

const OSC = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?/g;
const CSI = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
const STRING_SEQUENCES = /\x1b[PX^_][^\x1b]*(?:\x1b\\)?/g;
const TWO_CHAR_ESCAPE = /\x1b[ -/]*[0-~]/g;
/** GitLab Runner's collapsible-section markers: `section_start:1700000000:name[collapsed=true]\r`. */
// eslint-disable-next-line security/detect-unsafe-regex -- linear: every quantified token is bounded by a distinct delimiter
const SECTION_MARKER = /section_(?:start|end):\d+:[A-Za-z0-9_.-]+(?:\[[^\]\r\n]*\])?\r?/g;
const OTHER_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/**
 * Turns a job trace into plain text: ANSI/CSI/OSC and other escape sequences, section markers and stray control
 * characters are removed, `\r\n` becomes `\n` and a bare `\r` (progress bars) keeps only the last rewrite of the
 * line. The result is text for display; never write it to a terminal or into HTML unescaped.
 */
export function stripTerminalControl(raw: string): string {
  return raw
    .replace(OSC, "")
    .replace(STRING_SEQUENCES, "")
    .replace(CSI, "")
    .replace(TWO_CHAR_ESCAPE, "")
    .replace(SECTION_MARKER, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const rewrites = line.split("\r");
      return rewrites[rewrites.length - 1] || rewrites.find((part) => part.length > 0) || "";
    })
    .join("\n")
    .replace(OTHER_CONTROL, "");
}
