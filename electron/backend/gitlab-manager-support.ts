import type { GitLabConnectionCapabilities } from "../shared/types/state.js";
import { parseGitLabHostUrl } from "../shared/gitlab-host.js";
import { GITLAB_DEFAULT_HOST_URL } from "./gitlab-utils.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- GitLab responses are open-ended JSON decoded by the summary builders */
export type Raw = Record<string, any>;

/** A connection as the API client needs it (`apiBaseUrl` always derived by the backend) plus what the manager reads. */
export interface GitLabManagerConnection {
  id: string;
  hostUrl: string;
  apiBaseUrl: string;
  enabled?: boolean;
  tokenRef?: string;
  profileId?: string;
  label?: string;
  sshHost?: string;
  currentUserId?: string;
  currentUserLogin?: string;
  projectFilters?: string[];
  reviewRoot?: string;
  capabilities?: GitLabConnectionCapabilities | null;
  server?: { version?: string; plan?: string } | null;
  [key: string]: unknown;
}

export interface SyncWorkspace {
  id: string;
  cwd?: string;
  kind?: string;
  profileId?: string;
  panels?: unknown[];
  review?: Raw | null;
  [key: string]: unknown;
}

export interface SyncOptions {
  connections?: Array<Record<string, any> & { id: string }>;
  workspaces?: SyncWorkspace[];
  gitSnapshots?: Record<string, unknown>;
  activeProfileId?: string;
}

export type GitLabIdentity = { id: string; login: string };

export interface GitLabMetadata {
  scope: string;
  identity?: GitLabIdentity | Promise<GitLabIdentity>;
  projects: Map<number, { pending: Promise<Raw>; value?: never } | { value: Raw; at: number }>;
}

/** The raw MR plus everything fetched beyond it; kept per prKey so an unchanged MR is not re-hydrated. */
export interface MrExtras {
  /** `updated_at|sha|user_notes_count` of the MR this was fetched for. */
  stamp: string;
  /** The full single-MR object (the list endpoint omits `diff_refs`, `head_pipeline`, …). */
  mr: Raw;
  reviewers?: Raw[];
  reviewersComplete?: boolean;
  approvals?: Raw | null;
  approvalState?: Raw | null;
  discussions?: Raw[];
  /** False when the discussion walk hit the page cap or failed: threads must not be mirrored into the bridge. */
  discussionsComplete: boolean;
  headPipeline?: Raw | null;
  pipelineJobs?: Raw[];
  commitStatuses?: Raw[];
  checksIncomplete?: boolean;
}

export interface ActivityNote {
  id: string;
  discussionId: string;
  overview: boolean;
  authorLogin: string;
  authorName: string;
  body: string;
  at: string;
}

export interface DetectDeltasOptions {
  tracked: Record<string, any>;
  summary: Record<string, any>;
  internals: Record<string, any>;
  seedingConnection: boolean;
}

export interface GitLabVerifyResult {
  ok: true;
  login: string;
  name: string;
  avatarUrl: string;
  hostUrl: string;
  userId: string;
  isBot: boolean;
  server: { version: string; revision?: string; enterprise?: boolean; plan?: string; checkedAt: string };
  token: { scopes: string[]; expiresAt: string | null; granular: boolean; checkedAt: string } | null;
  capabilities: GitLabConnectionCapabilities;
  warnings: string[];
}

export interface GitLabCommentResult {
  discussionId: string;
  noteId: string;
}

export interface OpenReviewWorkspaceOptions {
  state: { workspaces: SyncWorkspace[]; windowSlots?: Array<{ profileId?: string }>; tabTemplates?: unknown[] };
  prKey: string;
  workspaceId?: string;
  callerProfileId?: string;
  forceReview?: boolean;
  isolated?: boolean;
}

export interface OpenQuickFixWorkspaceOptions {
  state: { workspaces: SyncWorkspace[]; windowSlots?: Array<{ profileId?: string }>; tabTemplates?: unknown[] };
  connectionId: string;
  /** Numeric project id; the clone URL is derived from `GET /projects/:id`, never taken from the caller. */
  projectId: number | string;
  baseBranch: string;
  newBranchName: string;
  callerProfileId?: string;
  /** Start the first commit of an empty repository (see `prepareQuickFixCheckout`). */
  initialCommit?: boolean;
  gitLabIssueRef?: { connectionId: string; projectId: number; iid: number; expectedUpdatedAt: string };
  assertIssueCurrent?: () => void | Promise<void>;
  refuseExistingWorktree?: boolean;
  expectedProjectPath?: string;
}

export const PROJECT_CACHE_TTL_MS = 10 * 60_000;

export const KNOWN_NOTE_IDS_CAP = 300;

export const VANISHED_CHECK_BUDGET = 5;

export const FOLLOW_POLL_BUDGET = 8;

export interface FollowedGitLabMergeRequest {
  host: string;
  profileId: string;
  userId: string;
  login: string;
  projectId: number;
  projectPath: string;
  iid: number;
  generation: string;
}

export function matchesFollowedGitLabScope(
  value: unknown,
  connection: GitLabManagerConnection,
  identity: { id: string; login: string },
): value is FollowedGitLabMergeRequest {
  const follow = value as Partial<FollowedGitLabMergeRequest> | null;
  const host = parseGitLabHostUrl(connection.hostUrl || GITLAB_DEFAULT_HOST_URL);
  return Boolean(
    host &&
    follow &&
    follow.host === `${host.origin}${host.pathPrefix}` &&
    follow.profileId === (connection.profileId || "default") &&
    follow.userId === identity.id &&
    follow.login === identity.login.toLowerCase() &&
    Number.isSafeInteger(follow.projectId) &&
    Number(follow.projectId) > 0 &&
    Number.isSafeInteger(follow.iid) &&
    Number(follow.iid) > 0 &&
    typeof follow.projectPath === "string" &&
    Boolean(follow.projectPath) &&
    typeof follow.generation === "string" &&
    Boolean(follow.generation),
  );
}

export const RATE_LIMIT_SKIP_FRACTION = 0.1;

export const ACTIVE_PIPELINE_STATES = new Set([
  "running",
  "pending",
  "created",
  "preparing",
  "waiting_for_resource",
  "waiting_for_callback",
  "scheduled",
]);

/** `[Draft]`, `Draft:` and `(Draft)` mark a draft (docs.gitlab.com/user/project/merge_requests/drafts, 2026-12-07). */
export const DRAFT_PREFIX = /^\s*(?:\[draft\]|\(draft\)|draft:)\s*/i;

export const errorText = (error: unknown): string => (error as Error)?.message || String(error);

export function mrStateToPrState(state: unknown): "open" | "merged" | "closed" | null {
  const value = String(state || "").toLowerCase();
  if (value === "opened" || value === "locked") return "open";
  if (value === "merged") return "merged";
  if (value === "closed") return "closed";
  return null;
}

export function stampOf(mr: Raw): string {
  return `${mr.updated_at ?? ""}|${mr.sha ?? ""}|${mr.user_notes_count ?? ""}`;
}

export function projectPathOf(mr: Raw): string {
  return String(mr.references?.full || "").replace(/!\d+$/, "");
}

export function assertSafeBranchName(name: string, label: string): void {
  const bad =
    !name ||
    name.startsWith("-") ||
    name.startsWith("/") ||
    name.endsWith("/") ||
    name.endsWith(".") ||
    name.endsWith(".lock") ||
    name.includes("..") ||
    name.includes("//") ||
    name.includes("@{") ||
    /[\s\x00-\x1f\x7f~^:?*[\\]/.test(name);
  if (bad) throw new Error(`Invalid ${label} "${name}".`);
}

/** From this server version a classic token gets the "fine-grained tokens" hint (heuristic, see `verifyConnection`). */
export const GRANULAR_TOKEN_HINT_MIN_VERSION = "19.0";

/** Budget of one whole job-log read; the mobile relay gives up on a request after 30 s (CLAUDE.md "Long actions answer at once"). */
export const JOB_LOG_DEADLINE_MS = 15_000;
