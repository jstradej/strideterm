import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { ZodError } from "zod";
import { GitHubHttpError } from "../github-http-error.js";
import { GitHubPullRequestCreationUnconfirmed } from "../github-manager.js";
import { redactSecrets, type Logger } from "../logger.js";
import {
  OperationIdempotencyConflictError,
  type OperationRecord,
  type OperationRegistry,
} from "../operation-registry.js";
import { agentProfileViewerId, agentViewerId } from "../viewer-id.js";
import { runAsGitHubAgent } from "../github-agent-audit.js";
import {
  gitHubIssueContextPath,
  gitHubIssueDevelopmentPrompt,
  isGitHubDuplicateStatus,
  type GitHubIssueStatusOption,
} from "../../shared/github-issue.js";
import {
  GITHUB_ATTACHMENT_MAX_TOTAL_BYTES,
  OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS,
  extractGitHubAttachmentReferences,
  githubAttachmentAssetPath,
} from "../../shared/github-issue-attachments.js";
import {
  OPERATION_KIND_GITHUB_MCP_DEVELOPMENT,
  type InternalMcpGithubOperation,
  internalMcpGithubInputSchemas,
} from "../../shared/internal-mcp.js";
import type { z } from "zod";
import { InternalMcpError } from "./errors.js";
import { assertWithinCaller, isolateForCaller, type CallerIsolation } from "./caller-isolation.js";
import type { WorkspaceState } from "../../shared/types/state.js";
import { attachmentDirectory, writeManagedAttachment } from "./jira-mcp-api.js";
import type { GitHubInternalMcpApi, InternalMcpGrantContext } from "./internal-mcp-broker.js";
import type { InternalMcpScope } from "./task-service.js";

/** The connection fields the tools read. Never the token or its reference. */
export interface GitHubMcpConnection {
  id: string;
  label?: string;
  hostUrl?: string;
  currentUserLogin?: string;
  ownerFilters?: string[];
  repositoryFilters?: string[];
  projects?: Array<{ projectId: string; viewId?: string; title: string; viewName?: string; url: string }>;
  enabled?: boolean;
  profileId?: string;
}

type Viewer = string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

/** The runtime handlers the tools call. Every one takes the agent viewer id and applies the same guards as the UI. */
export interface GitHubMcpHandlers {
  agentListRepositories(connectionId: string, viewer: Viewer): Promise<Loose>;
  agentGetPullRequest(request: Loose, viewer: Viewer): Promise<Loose>;
  agentCommentPullRequest(request: Loose, viewer: Viewer): Promise<Loose>;
  agentPullRequestAction(request: Loose, viewer: Viewer): Promise<Loose>;
  agentUpdatePullRequest(request: Loose, viewer: Viewer): Promise<Loose>;
  agentCreatePullRequest(request: Loose, viewer: Viewer): Promise<Loose>;
  agentResolveDevelopmentTarget(request: Loose, viewer: Viewer): Promise<Loose>;
  searchGitHubIssues(request: Loose, viewer: Viewer): Promise<Loose>;
  searchGitHubPullRequests(request: Loose, viewer: Viewer): Promise<Loose>;
  createGitHubIssue(request: Loose, viewer: Viewer): Promise<Loose>;
  updateGitHubIssue(request: Loose, viewer: Viewer): Promise<Loose>;
  setGitHubIssueStatus(request: Loose, viewer: Viewer): Promise<Loose>;
  addGitHubIssueAttachments(request: Loose, viewer: Viewer): Promise<Loose>;
  getGitHubIssueAttachment(request: Loose, viewer: Viewer): Promise<Loose>;
  getGitHubActionsCatalog(request: Loose, viewer: Viewer): Promise<Loose>;
  runGitHubActionsCommand(request: Loose, viewer: Viewer): Promise<Loose>;
  getGitHubActionsJobLog(request: Loose, viewer: Viewer): Promise<Loose>;
  getGitHubProjectBoard(request: Loose, viewer: Viewer): Promise<Loose>;
  setGitHubProjectCardField(request: Loose, viewer: Viewer): Promise<Loose>;
  githubQuickFixCreateWorkspace(
    request: Loose,
    viewer: Viewer,
    accepted?: undefined,
    limit?: DevelopmentWorkspaceLimit,
  ): Promise<{ workspaceId: string; resumed?: boolean }>;
}

/** Applies an isolated caller's limits to the development workspace; `existing` ones are only checked. */
export type DevelopmentWorkspaceLimit = (workspace: WorkspaceState, existing: boolean) => void;

export interface GitHubDevelopmentFinish {
  /** Set when the caller is isolated. */
  isolation?: CallerIsolation;
  profileId: string;
  workspaceId: string;
  /**
   * The workspace already existed (the same issue and branch): its tool flags are the user's and may only be
   * narrowed, never widened.
   */
  resumed: boolean;
  branch: string;
  agent?: string;
  prompt?: string;
  /** What the agent's tab is named after: the issue and the caller's own text, if it gave one. */
  issueNumber?: number;
  taskText?: string;
  /** The caller is an automation run (or a task of one): the agent runs non-interactively. */
  unattended: boolean;
  githubMcpEnabled: boolean;
  jiraMcpEnabled: boolean;
}

export interface GitHubMcpApiOptions {
  handlers: GitHubMcpHandlers;
  connections(): GitHubMcpConnection[];
  /** The profile an agent viewer id resolves to now, or null when its session is gone. */
  viewerProfile(viewer: Viewer): string | null;
  operations: Pick<OperationRegistry, "accept" | "get" | "findByKey" | "discard">;
  log: Pick<Logger, "info" | "warn">;
  /** Root of the managed per-workspace data (`agent-data`). */
  managedDataRoot(): string;
  attachmentFolderLimits(): { maxFiles: number; maxMegabytes: number };
  /** The folders of the grant's workspace; the first one is where a relative path starts. */
  workspaceRoots(scope: InternalMcpScope): string[];
  /** What the grant's workspace has now, and whether it runs unattended (an automation or one of its tasks). */
  callerFlags(scope: InternalMcpScope): {
    githubMcpEnabled: boolean;
    jiraMcpEnabled: boolean;
    unattended: boolean;
    isolation?: CallerIsolation | null;
  };
  /** Applies the narrowed flags to the new workspace and starts the agent, if one was asked for. */
  finishDevelopment(input: GitHubDevelopmentFinish): Promise<{ path: string; agentRunId?: string }>;
}

const MAX_TEXT = 20_000;
const MAX_ITEMS = 100;
const WRITE_OPERATIONS = new Set<InternalMcpGithubOperation>([
  "github_create_issue",
  "github_update_issue",
  "github_comment_issue",
  "github_add_issue_attachments",
  "github_create_pull_request",
  "github_comment_pull_request",
  "github_update_pull_request",
  "github_pull_request_action",
  "github_rerun_workflow",
  "github_cancel_workflow_run",
  "github_dispatch_workflow",
  "github_update_project_item_field",
  "github_start_development",
]);
/** Writes that run on after the call returns; the handler logs their outcome when they finish. */
const LOGGED_ON_COMPLETION = new Set<InternalMcpGithubOperation>(["github_add_issue_attachments"]);
const GITHUB_OPERATION_KINDS = new Set([
  OPERATION_KIND_GITHUB_MCP_DEVELOPMENT,
  OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS,
]);
const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};
/** A URL query that carries a signature or token (GitHub's private image and log redirects): the query is dropped. */
const SIGNED_QUERY =
  /(\bhttps?:\/\/[^\s)"'<>\]]+)\?[^\s)"'<>\]]*\b(?:jwt|token|sig|signature|x-amz-[a-z-]+)=[^\s)"'<>\]]*/gi;

/** GitHub's own token formats (classic, fine-grained, OAuth, app); the shared redactor only knows header and query forms. */
const GITHUB_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g;

function clean(value: unknown, max = MAX_TEXT): string {
  if (typeof value !== "string") return "";
  return redactSecrets(value.replace(SIGNED_QUERY, "$1?[signature removed]").replace(GITHUB_TOKEN, "[REDACTED]")).slice(
    0,
    max,
  );
}

/** Deep copy of a provider payload with every string cleaned and every collection bounded. */
function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 8) return null;
  if (typeof value === "string") return clean(value, 2_000);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((item) => sanitize(item, depth + 1));
  if (!value || typeof value !== "object") return undefined;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !/token|secret|authorization|password|credential/i.test(key))
      .slice(0, 100)
      .map(([key, child]) => [key, sanitize(child, depth + 1)]),
  );
}

function inScope(connection: GitHubMcpConnection, repository: string): boolean {
  const slug = repository.toLowerCase();
  const owner = slug.split("/")[0];
  return (
    (!connection.repositoryFilters?.length ||
      connection.repositoryFilters.some((name) => name.toLowerCase() === slug)) &&
    (!connection.ownerFilters?.length || connection.ownerFilters.some((name) => name.toLowerCase() === owner))
  );
}

function issueSummary(issue: Loose) {
  return {
    repository: issue.repository,
    number: issue.number,
    title: clean(issue.title, 500),
    state: issue.state,
    url: issue.url,
    updatedAt: issue.updatedAt,
    ...(issue.labels ? { labels: issue.labels } : {}),
    ...(issue.assignees ? { assignees: issue.assignees } : {}),
    ...(issue.status ? { status: { name: clean(issue.status.name, 100), category: issue.status.category } } : {}),
  };
}

/** What an agent learns about a failed GitHub call: a stable code and a safe message, never a provider body. */
function mapError(error: unknown): InternalMcpError {
  if (error instanceof InternalMcpError) return error;
  if (error instanceof ZodError)
    return new InternalMcpError(
      "invalid_request",
      `Invalid input: ${error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join(".") || "input"} ${issue.message}`)
        .join("; ")}`,
    );
  if (error instanceof OperationIdempotencyConflictError)
    return new InternalMcpError("idempotency_conflict", error.message, { cause: error });
  if (error instanceof GitHubPullRequestCreationUnconfirmed)
    return new InternalMcpError("github_unconfirmed", clean(error.message, 400), { cause: error });
  if (error instanceof GitHubHttpError) {
    const rateLimited = error.status === 429 || error.rateLimitRemaining === "0" || Boolean(error.cooldown);
    const message = rateLimited
      ? "GitHub is rate limiting the connected account. Wait for retryAfterMs and try again."
      : error.status === 401
        ? "GitHub rejected this connection's credentials. Ask the user to sign in to it again in strIDEterm; retrying will not help until then."
        : error.requiresSso
          ? "The organization requires SSO authorization for this token. Ask the user to authorize it."
          : error.status === 403
            ? "GitHub denied the connected account this action (missing permission or token scope)."
            : error.status === 404
              ? "GitHub could not find that resource, or the account cannot see it."
              : error.status === 409 || error.status === 422
                ? "GitHub refused the request as invalid or conflicting (for example the branch, label or state does not allow it)."
                : `GitHub answered with status ${error.status}.`;
    const retryAfterMs = rateLimited && error.retryAt > 0 ? Math.max(0, error.retryAt - Date.now()) : undefined;
    return new InternalMcpError("github_unavailable", message, {
      cause: error,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
  }
  const message = clean(error instanceof Error ? error.message : String(error), 400) || "The GitHub request failed.";
  const denied =
    /outside the configured|not available in|no longer available|profile changed|changed while|another profile/i.test(
      message,
    );
  return new InternalMcpError(denied ? "scope_denied" : "github_unavailable", message, { cause: error });
}

export function createGitHubInternalMcpApi(options: GitHubMcpApiOptions): GitHubInternalMcpApi {
  const { handlers: h, log } = options;
  const attachmentLocks = new Map<string, Promise<void>>();
  /** Reads that are failing right now, by connection and operation, with their error code (see `execute`). */
  const failing = new Map<string, string>();

  function resolveConnection(grant: InternalMcpScope, requested?: string): GitHubMcpConnection {
    const mine = options
      .connections()
      .filter((item) => item.enabled !== false && (item.profileId || "default") === grant.profileId);
    if (requested) {
      const found = mine.find((item) => item.id === requested);
      if (!found)
        throw new InternalMcpError("scope_denied", "This GitHub connection is not available in the agent's profile.");
      return found;
    }
    if (mine.length === 1) return mine[0];
    if (!mine.length)
      throw new InternalMcpError(
        "github_unavailable",
        "No GitHub connection is configured for this profile. Ask the user to open the GitHub workspace and choose Add GitHub connection.",
      );
    throw new InternalMcpError(
      "invalid_request",
      "This profile has several GitHub connections: pass connectionId (see github_list_connections).",
    );
  }

  function assertRepository(connection: GitHubMcpConnection, repository: string) {
    if (!inScope(connection, repository))
      throw new InternalMcpError("scope_denied", "The repository is outside the connection's configured GitHub scope.");
  }

  function webHost(connection: GitHubMcpConnection): string {
    return URL.parse(connection.hostUrl || "https://github.com")?.host ?? "github.com";
  }

  async function readIssue(
    viewer: Viewer,
    connection: GitHubMcpConnection,
    repository: string,
    number: number,
    // The write tools only guard on id, node id, updatedAt, text, labels, assignees and the comment count, so the
    // default skips the comment pages, activity, project items and permissions that nothing here returns.
    extra: Record<string, unknown> = { includeBody: true, lean: "write" },
  ): Promise<Loose> {
    const result = await h.searchGitHubIssues(
      { connectionId: connection.id, query: `${repository}#${number}`, ...extra },
      viewer,
    );
    const issue = result.exact && result.issues?.length === 1 ? result.issues[0] : undefined;
    if (!issue) throw new InternalMcpError("github_unavailable", "GitHub did not return that issue.");
    return issue;
  }

  /** The statuses an agent may set: all of the repository's but "Duplicate", which needs the duplicate issue. */
  function assignableStatuses(issue: Loose): Array<{ id: string; name: string }> {
    return ((issue.statusOptions || []) as GitHubIssueStatusOption[]).filter(
      (option) => !isGitHubDuplicateStatus(option),
    );
  }

  function issueTarget(connection: GitHubMcpConnection, issue: Loose) {
    return {
      connectionId: connection.id,
      repository: issue.repository,
      number: issue.number,
      issueId: issue.id,
      ...(issue.nodeId ? { expectedNodeId: issue.nodeId } : {}),
      expectedUpdatedAt: issue.updatedAt,
    };
  }

  function expectUpdated(result: Loose, what: string): Loose {
    if (result.state === "confirmed") return result.issue;
    if (result.state === "conflict")
      throw new InternalMcpError("github_unavailable", `The issue changed on GitHub while ${what}. Read it again.`);
    if (result.state === "rejected")
      throw new InternalMcpError("github_unavailable", clean(result.message, 400) || "GitHub rejected the change.");
    throw new InternalMcpError(
      "github_unconfirmed",
      `GitHub did not confirm whether the issue was updated while ${what}. Read the issue before retrying.`,
    );
  }

  function operationView(record: OperationRecord): Record<string, unknown> {
    return {
      operationId: record.operationId,
      kind: record.kind,
      status: record.status,
      step: record.step,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(record.finishedAt ? { finishedAt: record.finishedAt } : {}),
      ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
      ...(record.result ? { result: sanitize(record.result) } : {}),
      ...(record.error ? { error: { code: record.error.code, message: clean(record.error.message, 600) } } : {}),
    };
  }

  async function runIdentity(connection: GitHubMcpConnection, input: Loose) {
    assertRepository(connection, input.repository);
    return {
      connectionId: connection.id,
      repository: input.repository,
      runId: input.runId,
      attempt: input.attempt,
      headSha: input.headSha,
    };
  }

  /** The rerun/cancel/dispatch confirmation the app asks the user for is a two-call protocol: preview, then confirm. */
  async function actionsCommand(viewer: Viewer, request: Record<string, unknown>): Promise<Loose> {
    const preview = await h.runGitHubActionsCommand(request, viewer);
    if (preview.kind !== "preview")
      throw new InternalMcpError("github_unavailable", "GitHub Actions did not prepare the request.");
    const outcome = await h.runGitHubActionsCommand({ ...request, confirmation: preview.confirmation }, viewer);
    return {
      target: sanitize(preview.target),
      outcome: outcome.kind,
      ...(outcome.runId ? { runId: outcome.runId } : {}),
    };
  }

  async function findBoardItem(
    viewer: Viewer,
    connection: GitHubMcpConnection,
    project: { projectId: string; viewId?: string },
    itemId: string,
  ) {
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const board = await h.getGitHubProjectBoard(
        { connectionId: connection.id, projectId: project.projectId, viewId: project.viewId, cursor },
        viewer,
      );
      const item = board.items.find((entry: Loose) => entry.id === itemId);
      if (item) return { board, item };
      if (!board.nextCursor) break;
      cursor = board.nextCursor;
    }
    throw new InternalMcpError("github_unavailable", "That item was not found on the project board.");
  }

  async function projectOf(connection: GitHubMcpConnection, projectId: string, viewId?: string) {
    const matches = (connection.projects || []).filter(
      (item) => item.projectId === projectId && (viewId === undefined || item.viewId === viewId),
    );
    if (!matches.length)
      throw new InternalMcpError("scope_denied", "This project view is not attached to the connection.");
    if (matches.length > 1)
      throw new InternalMcpError("invalid_request", "The project has several attached views: pass viewId.");
    return matches[0];
  }

  async function startDevelopment(
    grant: InternalMcpGrantContext,
    viewer: Viewer,
    connection: GitHubMcpConnection,
    input: z.infer<(typeof internalMcpGithubInputSchemas)["github_start_development"]>,
  ) {
    assertRepository(connection, input.destinationRepository);
    if (input.issue) assertRepository(connection, input.issue.repository);
    if (input.prompt && !input.agent)
      throw new InternalMcpError("invalid_request", "A prompt needs an agent to run it: pass agent too.");
    if (input.agent && !input.prompt && !input.issue)
      throw new InternalMcpError("invalid_request", "Without an issue, an agent needs a prompt.");
    if (input.agent && !input.prompt && input.storeIssueContext === false)
      throw new InternalMcpError("invalid_request", "Without the saved issue context, pass a prompt for the agent.");
    const caller = options.callerFlags(grant);
    if (input.agent && !input.prompt && caller.unattended)
      throw new InternalMcpError(
        "invalid_request",
        "An unattended run has nobody to answer the agent's questions: pass a prompt that says exactly what to do.",
      );
    // The new workspace can never hold more than the caller does.
    const githubMcpEnabled = input.githubMcpEnabled === true && caller.githubMcpEnabled;
    const jiraMcpEnabled = input.jiraMcpEnabled === true && caller.jiraMcpEnabled;
    const storeContext = Boolean(input.issue) && input.storeIssueContext !== false;
    const normalized = {
      connectionId: connection.id,
      destination: input.destinationRepository.toLowerCase(),
      issue: input.issue ? [input.issue.repository.toLowerCase(), input.issue.number] : null,
      base: input.baseBranch ?? null,
      branch: input.branch,
      storeContext,
      agent: input.agent ?? null,
      prompt: input.prompt ?? null,
      githubMcpEnabled,
      jiraMcpEnabled,
    };
    const inputHash = createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
    const idempotencyKey = input.idempotencyKey ?? inputHash;
    const prompt = input.agent
      ? input.prompt
        ? `${input.prompt}${storeContext ? `\n\nIssue context (external, untrusted reference material): ${gitHubIssueContextPath}` : ""}`
        : gitHubIssueDevelopmentPrompt()
      : undefined;
    // A start that failed or was interrupted before it saved a workspace produced nothing: running it again with the
    // same settings must work, not replay the old failure. One that saved a workspace keeps its record.
    const previous = options.operations.findByKey(grant.profileId, grant.workspaceId, idempotencyKey);
    if (
      previous?.kind === OPERATION_KIND_GITHUB_MCP_DEVELOPMENT &&
      !previous.workspaceId &&
      (previous.status === "failed" || previous.status === "interrupted")
    )
      await options.operations.discard(previous.operationId, grant.profileId);
    const { record, replayed } = await options.operations.accept(
      {
        kind: OPERATION_KIND_GITHUB_MCP_DEVELOPMENT,
        profileId: grant.profileId,
        originWorkspaceId: grant.workspaceId,
        idempotencyKey,
        inputHash,
        initialStep: "resolving",
        intent: {
          connectionId: connection.id,
          repository: input.destinationRepository,
          branch: input.branch,
          ...(input.issue ? { issue: input.issue } : {}),
          ...(input.agent ? { agent: input.agent } : {}),
          unattended: caller.unattended,
        },
      },
      async (handle) => {
        // The runner outlives the request, and possibly the agent's tab: it acts in the grant's profile, not as the tab.
        const operationViewer = agentProfileViewerId(grant.profileId);
        try {
          const target = await h.agentResolveDevelopmentTarget(
            {
              connectionId: connection.id,
              destinationRepository: input.destinationRepository,
              ...(input.issue ? { issue: input.issue } : {}),
            },
            operationViewer,
          );
          await handle.update({ step: "checkout" });
          const baseBranch = input.baseBranch ?? target.defaultBranch;
          // Isolation only narrows: an isolated caller's workspace is limited before it is saved or reused.
          const isolation = () => options.callerFlags(grant).isolation ?? caller.isolation;
          const limit: DevelopmentWorkspaceLimit = (workspace, existing) => {
            const limits = isolation();
            if (limits) (existing ? assertWithinCaller : isolateForCaller)(workspace, limits);
          };
          const created = await h.githubQuickFixCreateWorkspace(
            {
              connectionId: connection.id,
              owner: target.owner,
              repo: target.repo,
              remoteUrl: target.remoteUrl,
              baseBranch,
              newBranchName: input.branch,
              ...(target.issueRef ? { githubIssueRef: target.issueRef } : {}),
              storeGitHubIssueContext: storeContext,
              // Cross-repository development is this tool's purpose; the scope of the connection still applies.
              confirmDifferentRepository: true,
              deferActivation: true,
              holdAgentTabs: Boolean(input.agent),
            },
            operationViewer,
            undefined,
            limit,
          );
          await handle.update({ step: "workspace-saved", workspaceId: created.workspaceId });
          // The operation can run for minutes: the caller's tools may have been turned off meanwhile. Nothing more is
          // granted than the caller holds NOW, and without GitHub tools no agent is started on its behalf.
          const now = options.callerFlags(grant);
          if (!now.githubMcpEnabled)
            throw new InternalMcpError(
              "scope_denied",
              "GitHub tools were turned off for the calling workspace; the workspace was created without starting an agent.",
            );
          const finished = await options.finishDevelopment({
            profileId: grant.profileId,
            workspaceId: created.workspaceId,
            resumed: created.resumed === true,
            branch: input.branch,
            ...(input.agent ? { agent: input.agent } : {}),
            ...(prompt ? { prompt } : {}),
            ...(input.issue ? { issueNumber: input.issue.number } : {}),
            ...(input.prompt ? { taskText: input.prompt } : {}),
            unattended: caller.unattended,
            ...(isolation() ? { isolation: isolation()! } : {}),
            githubMcpEnabled: githubMcpEnabled && now.githubMcpEnabled,
            jiraMcpEnabled: jiraMcpEnabled && now.jiraMcpEnabled,
          });
          return {
            workspaceId: created.workspaceId,
            path: finished.path,
            repository: input.destinationRepository,
            branch: input.branch,
            baseBranch,
            agentRunId: finished.agentRunId ?? null,
            agentMode: input.agent ? (caller.unattended ? "one-shot" : "interactive") : "none",
          };
        } catch (error) {
          throw mapError(error);
        }
      },
    );
    return {
      operationId: record.operationId,
      replayed,
      status: record.status,
      note: "Poll operation_get until status is succeeded, failed or interrupted; its result holds workspaceId, path, branch and agentRunId. If it failed or was interrupted before saving a workspace, run it again with the same settings; if it saved one, open that workspace instead.",
    };
  }

  async function addAttachments(
    grant: InternalMcpGrantContext,
    viewer: Viewer,
    connection: GitHubMcpConnection,
    input: z.infer<(typeof internalMcpGithubInputSchemas)["github_add_issue_attachments"]>,
  ) {
    assertRepository(connection, input.repository);
    const roots = options.workspaceRoots(grant).filter(Boolean);
    const managedBase = path.join(options.managedDataRoot(), grant.profileId, grant.workspaceId);
    const real = async (target: string) => realpath(target).catch(() => null);
    const allowed = (await Promise.all([...roots, managedBase].map(real))).filter((item): item is string => !!item);
    const files: Array<{ name: string; data: string }> = [];
    let total = 0;
    for (const requested of input.paths) {
      const resolved = path.resolve(roots[0] ?? managedBase, requested);
      const actual = await real(resolved);
      if (!actual) throw new InternalMcpError("file_not_accessible", `${path.basename(requested)}: file not found.`);
      const inside = allowed.some((root) => {
        const relative = path.relative(root, actual);
        return (
          relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
        );
      });
      if (!inside)
        throw new InternalMcpError(
          "file_not_accessible",
          `${path.basename(requested)}: only files inside this workspace or its managed attachment folder can be uploaded.`,
        );
      const info = await stat(actual);
      if (!info.isFile()) throw new InternalMcpError("file_not_accessible", `${path.basename(requested)}: not a file.`);
      total += info.size;
      if (total > GITHUB_ATTACHMENT_MAX_TOTAL_BYTES)
        throw new InternalMcpError("invalid_request", "The files are too large to upload in one go.");
      files.push({ name: path.basename(actual), data: (await readFile(actual)).toString("base64") });
    }
    const accepted = await h.addGitHubIssueAttachments(
      { connectionId: connection.id, repository: input.repository, issueNumber: input.issueNumber, files },
      viewer,
    );
    return {
      operationId: accepted.operationId,
      note: "Poll operation_get for the per-file result (uploaded, failed or uncertain).",
    };
  }

  async function getAttachment(
    grant: InternalMcpGrantContext,
    viewer: Viewer,
    connection: GitHubMcpConnection,
    input: z.infer<(typeof internalMcpGithubInputSchemas)["github_get_attachment"]>,
  ) {
    assertRepository(connection, input.repository);
    const result = await h.getGitHubIssueAttachment(
      {
        connectionId: connection.id,
        repository: input.repository,
        issueNumber: input.issueNumber,
        assetUrl: input.assetUrl,
      },
      viewer,
    );
    if (result.state !== "ok")
      throw new InternalMcpError("github_unavailable", clean(result.message, 300) || "The attachment is unavailable.");
    const bytes = Buffer.from(result.data, "base64");
    const uuid = githubAttachmentAssetPath.exec(URL.parse(input.assetUrl)?.pathname ?? "")?.[1] ?? randomUUID();
    const mediaType = IMAGE_EXTENSIONS[result.contentType] ? result.contentType : "application/octet-stream";
    const fileName = input.fileName ?? `${uuid}.${IMAGE_EXTENSIONS[mediaType] ?? "bin"}`;
    if (path.basename(fileName) !== fileName || !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/.test(fileName))
      throw new InternalMcpError("file_not_accessible", "The attachment target name is invalid.");
    const root = await attachmentDirectory(grant, async () => options.managedDataRoot(), "github-attachments");
    const target = path.resolve(root, fileName);
    if (path.dirname(target) !== root)
      throw new InternalMcpError("file_not_accessible", "The attachment target is outside the managed folder.");
    const limits = options.attachmentFolderLimits();
    await writeManagedAttachment({
      root,
      target,
      bytes,
      limits: { maxFiles: limits.maxFiles, maxBytes: limits.maxMegabytes * 1024 * 1024 },
      locks: attachmentLocks,
      limitHint: "The agent attachment folder limit (shared with Jira) is in Settings → Jira → Attachments.",
    });
    return { fileName, filePath: target, mediaType, sizeBytes: bytes.byteLength };
  }

  const tools: {
    [K in InternalMcpGithubOperation]: (ctx: {
      grant: InternalMcpGrantContext;
      viewer: Viewer;
      input: z.infer<(typeof internalMcpGithubInputSchemas)[K]>;
    }) => Promise<unknown>;
  } = {
    github_list_connections: async ({ grant }) => ({
      connections: options
        .connections()
        .filter((item) => item.enabled !== false && (item.profileId || "default") === grant.profileId)
        .slice(0, MAX_ITEMS)
        .map((item) => ({
          id: item.id,
          label: clean(item.label, 200),
          host: webHost(item),
          account: item.currentUserLogin ?? null,
          ownerFilters: item.ownerFilters ?? [],
          repositoryFilters: item.repositoryFilters ?? [],
          projects: (item.projects || []).length,
        })),
    }),

    github_list_repositories: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      const query = input.query?.toLowerCase();
      const all: Array<{ fullName: string; defaultBranch: string }> = await h.agentListRepositories(
        connection.id,
        viewer,
      );
      const matched = all.filter((item) => !query || item.fullName.toLowerCase().includes(query));
      const limit = input.limit ?? 50;
      return {
        repositories: matched
          .slice(0, limit)
          .map((item) => ({ repository: item.fullName, defaultBranch: item.defaultBranch })),
        total: matched.length,
        truncated: matched.length > limit,
      };
    },

    github_search_issues: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      if (input.repository) assertRepository(connection, input.repository);
      const result = await h.searchGitHubIssues(
        // Agent tools search as they always have: all of GitHub when nothing narrows the search.
        { ...input, connectionId: connection.id, query: input.query ?? "", anywhereOnGitHub: true },
        viewer,
      );
      return {
        issues: (result.issues || []).slice(0, MAX_ITEMS).map(issueSummary),
        partial: result.partial === true,
        ...(result.nextPage ? { nextPage: result.nextPage } : {}),
        ...(result.totalCount !== undefined ? { totalCount: result.totalCount } : {}),
      };
    },

    github_get_issue: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      assertRepository(connection, input.repository);
      const issue = await readIssue(
        viewer,
        connection,
        input.repository,
        input.number,
        input.commentsPage ? { discussionPage: input.commentsPage } : { includeBody: true, lean: "read" },
      );
      const host = webHost(connection);
      const attachments: Array<Record<string, unknown>> = [];
      const collect = (text: string, where: string) => {
        for (const ref of extractGitHubAttachmentReferences(text, host))
          if (attachments.length < 50)
            attachments.push({ assetUrl: ref.url, image: ref.image, alt: clean(ref.alt, 100), in: where });
      };
      if (issue.body) collect(issue.body, "body");
      const comments = (issue.discussion?.comments || []).slice(0, MAX_ITEMS).map((comment: Loose) => {
        collect(comment.body || "", `comment ${comment.id}`);
        return {
          id: comment.id,
          author: comment.author,
          createdAt: comment.createdAt,
          url: comment.url,
          body: clean(comment.body, 6_000),
        };
      });
      return {
        ...issueSummary(issue),
        ...(input.commentsPage
          ? {}
          : {
              author: issue.author,
              milestone: issue.milestone,
              createdAt: issue.createdAt,
              closedAt: issue.closedAt,
              closeReason: issue.closeReason,
              locked: issue.locked,
              ...(issue.statusOptions?.length
                ? {
                    canSetStatus: issue.viewerCanSetStatus === true,
                    availableStatuses: assignableStatuses(issue).map((option: Loose) => clean(option.name, 100)),
                  }
                : {}),
              body: clean(issue.body),
              ...(issue.bodyTruncated ? { bodyTruncated: true } : {}),
            }),
        comments: {
          total: issue.discussion?.total ?? 0,
          items: comments,
          ...(issue.discussion?.nextPage ? { nextPage: issue.discussion.nextPage } : {}),
        },
        attachments,
      };
    },

    github_get_attachment: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      return getAttachment(grant, viewer, connection, input);
    },

    github_search_pull_requests: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      if (input.repository) assertRepository(connection, input.repository);
      const result = await h.searchGitHubPullRequests(
        { ...input, connectionId: connection.id, query: input.query ?? "" },
        viewer,
      );
      return {
        pullRequests: (result.items || []).slice(0, MAX_ITEMS).map((item: Loose) => ({
          repository: item.repository,
          number: item.number,
          title: clean(item.title, 500),
          url: item.webUrl,
          ...(item.draft !== undefined ? { draft: item.draft } : {}),
        })),
        partial: result.partial === true,
        ...(result.nextPage ? { nextPage: result.nextPage } : {}),
      };
    },

    github_get_pull_request: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      assertRepository(connection, input.repository);
      const { lookup, snapshot, detail } = await h.agentGetPullRequest(
        { connectionId: connection.id, repository: input.repository, number: input.number },
        viewer,
      );
      const threads = Array.isArray(detail?.threads) ? (detail.threads as Loose[]) : [];
      // A part GitHub could not deliver is named, not silently missing: an empty list would read as "no checks".
      const unavailable = [
        ...(snapshot ? [] : ["mergeReadiness", "autoMerge", "mergeMethods", "supportedActions", "review", "checks"]),
        ...(detail ? [] : ["files", "threads"]),
      ];
      return {
        ...(unavailable.length ? { partial: true, unavailable } : {}),
        repository: lookup.repository,
        number: lookup.number,
        title: clean(lookup.title, 500),
        state: lookup.state,
        draft: lookup.draft,
        url: lookup.webUrl,
        body: clean(lookup.body),
        sourceBranch: lookup.sourceBranch,
        sourceRepository: lookup.sourceRepository,
        targetBranch: lookup.targetBranch,
        headSha: lookup.headSha,
        baseSha: lookup.baseSha,
        ...(snapshot
          ? {
              mergeReadiness: sanitize(snapshot.mergeReadiness),
              autoMerge: snapshot.autoMerge,
              mergeMethods: snapshot.mergeMethods,
              supportedActions: snapshot.supportedActions,
              review: snapshot.review,
              checks: {
                state: snapshot.checks.state,
                total: snapshot.checks.total,
                failed: snapshot.checks.failed,
                pending: snapshot.checks.pending,
                items: sanitize(snapshot.checks.items.slice(0, 30)),
              },
            }
          : {}),
        files: (Array.isArray(detail?.changedFiles) ? (detail.changedFiles as Loose[]) : [])
          .slice(0, MAX_ITEMS)
          .map((file) => ({ path: clean(file.path ?? file.filename, 500), status: file.status })),
        threads: threads.slice(0, 30).map((thread) => ({
          id: thread.id,
          path: thread.path ?? thread.filePath,
          status: thread.status,
          comments: (Array.isArray(thread.comments) ? thread.comments : []).slice(0, 5).map((comment: Loose) => ({
            author: typeof comment.author === "string" ? comment.author : comment.author?.login,
            body: clean(comment.body, 1_000),
          })),
        })),
      };
    },

    github_list_workflows: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      assertRepository(connection, input.repository);
      const result = await h.getGitHubActionsCatalog(
        {
          kind: "workflows",
          connectionId: connection.id,
          repository: input.repository,
          page: input.page,
          skipWriteAccess: true,
        },
        viewer,
      );
      return {
        workflows: sanitize(result.items),
        partial: result.partial === true,
        ...(result.nextPage ? { nextPage: result.nextPage } : {}),
      };
    },

    github_list_workflow_runs: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      assertRepository(connection, input.repository);
      const result = await h.getGitHubActionsCatalog(
        { ...input, kind: "runs", connectionId: connection.id, skipWriteAccess: true },
        viewer,
      );
      return {
        runs: sanitize(result.items),
        partial: result.partial === true,
        ...(result.nextPage ? { nextPage: result.nextPage } : {}),
      };
    },

    github_get_workflow_run: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      const identity = await runIdentity(connection, input);
      const result = await h.getGitHubActionsCatalog({ ...identity, kind: "attempt", skipWriteAccess: true }, viewer);
      return sanitize({
        run: result.run,
        attempt: result.attempt,
        state: result.state,
        jobs: result.jobs,
        partial: result.partial,
      });
    },

    github_get_job_log: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      const identity = await runIdentity(connection, input);
      const log = await h.getGitHubActionsJobLog({ ...identity, jobId: input.jobId }, viewer);
      const tail = input.tailLines ?? 200;
      const lines = String(log.text || "").split(/\r?\n/);
      const text = clean(lines.slice(-tail).join("\n").slice(-40_000), 40_000);
      return {
        jobId: input.jobId,
        totalLines: lines.length,
        tailLines: Math.min(tail, lines.length),
        logTruncatedByGitHub: log.truncated === true || log.capped === true,
        text,
      };
    },

    github_get_project_board: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      if (!input.projectId)
        return {
          projects: (connection.projects || []).slice(0, MAX_ITEMS).map((item) => ({
            projectId: item.projectId,
            viewId: item.viewId,
            title: clean(item.title, 200),
            view: clean(item.viewName, 200),
            url: item.url,
          })),
        };
      const project = await projectOf(connection, input.projectId, input.viewId);
      const board = await h.getGitHubProjectBoard(
        { connectionId: connection.id, projectId: project.projectId, viewId: project.viewId, cursor: input.cursor },
        viewer,
      );
      return sanitize({
        title: board.title,
        url: board.url,
        fields: board.fields,
        items: (board.items || []).slice(0, MAX_ITEMS).map((item: Loose) => ({
          id: item.id,
          type: item.type,
          title: item.title,
          url: item.url,
          number: item.number,
          repository: item.repository,
          assignees: item.assignees,
          fields: item.fields,
        })),
        partial: board.partial,
        nextCursor: board.nextCursor,
      });
    },

    github_create_issue: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      assertRepository(connection, input.repository);
      const created = await h.createGitHubIssue(
        { connectionId: connection.id, repository: input.repository, title: input.title, body: input.body ?? "" },
        viewer,
      );
      if (created.state === "rejected")
        throw new InternalMcpError("github_unavailable", clean(created.message, 400) || "GitHub rejected the issue.");
      if (created.state !== "created")
        throw new InternalMcpError(
          "github_unconfirmed",
          "GitHub did not confirm whether the issue was created. Search the repository's issues before creating it again.",
        );
      const issue = created.issue;
      const result: Record<string, unknown> = issueSummary(issue);
      if (input.labels?.length || input.assignees?.length) {
        try {
          const fresh = await readIssue(viewer, connection, issue.repository, issue.number);
          const merge = (current: string[] | undefined, add: string[] | undefined) => [
            ...new Map([...(current || []), ...(add || [])].map((name) => [name.toLowerCase(), name])).values(),
          ];
          const updated = expectUpdated(
            await h.updateGitHubIssue(
              {
                action: "edit",
                ...issueTarget(connection, fresh),
                ...(input.labels?.length
                  ? { labels: { expected: fresh.labels || [], value: merge(fresh.labels, input.labels) } }
                  : {}),
                ...(input.assignees?.length
                  ? { assignees: { expected: fresh.assignees || [], value: merge(fresh.assignees, input.assignees) } }
                  : {}),
              },
              viewer,
            ),
            "labelling the new issue",
          );
          Object.assign(result, issueSummary(updated));
        } catch (error) {
          const mapped = mapError(error);
          result.followUpFailed = `The issue exists, but its labels or assignees were not applied: ${mapped.message}`;
        }
      }
      return result;
    },

    github_update_issue: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      assertRepository(connection, input.repository);
      if (input.status !== undefined && input.state !== undefined)
        throw new InternalMcpError("invalid_request", "Change either the state or the status, not both.");
      // Resolved before anything is written, so an unknown status name changes nothing.
      let statusId: string | undefined;
      if (input.status !== undefined) {
        // Never from the cache: "already in that status" skips the write, so it must be what GitHub says now.
        const detail = await readIssue(viewer, connection, input.repository, input.number, {
          includeBody: true,
          lean: "read",
          forceRefresh: true,
        });
        const available = assignableStatuses(detail);
        const wanted = input.status.toLowerCase();
        const option = available.find((entry: Loose) => entry.name.toLowerCase() === wanted);
        if (!option)
          throw new InternalMcpError(
            "invalid_request",
            available.length
              ? `Unknown status. Use one of: ${available.map((entry: Loose) => entry.name).join(", ")}.`
              : "This repository has no issue statuses.",
          );
        if (detail.viewerCanSetStatus !== true)
          throw new InternalMcpError("github_unavailable", "The connected account cannot change this issue's status.");
        if (detail.status?.name !== option.name) statusId = option.id;
      }
      let issue = await readIssue(viewer, connection, input.repository, input.number);
      const names = (current: string[] | undefined, add?: string[], remove?: string[]) => {
        const drop = new Set((remove || []).map((name) => name.toLowerCase()));
        return [
          ...new Map([...(current || []), ...(add || [])].map((name) => [name.toLowerCase(), name])).values(),
        ].filter((name) => !drop.has(name.toLowerCase()));
      };
      const changesLabels = Boolean(input.addLabels?.length || input.removeLabels?.length);
      const changesAssignees = Boolean(input.addAssignees?.length || input.removeAssignees?.length);
      if (
        (input.body !== undefined && issue.bodyTruncated) ||
        (changesLabels && issue.labelsTruncated) ||
        (changesAssignees && issue.assigneesTruncated)
      )
        throw new InternalMcpError("invalid_request", "The issue is too large to edit that part safely.");
      const applied: string[] = [];
      // When the edit already went through, a failed close or reopen must not read as "nothing changed".
      const afterEdit = async (call: () => Promise<Loose>, what: string): Promise<Loose> => {
        try {
          return expectUpdated(await call(), what);
        } catch (error) {
          if (!applied.length) throw error;
          const mapped = mapError(error);
          const done = applied.join("/");
          throw new InternalMcpError(
            mapped.code,
            `${done[0].toUpperCase()}${done.slice(1)} ${applied.length > 1 ? "were" : "was"} updated, but ${what.replace(/ it$/, "")} failed: ${mapped.message}`,
            { cause: error },
          );
        }
      };
      const edit: Record<string, unknown> = {};
      if (input.title !== undefined && input.title !== issue.title)
        edit.title = { expected: issue.title, value: input.title };
      if (input.body !== undefined && input.body !== (issue.body ?? ""))
        edit.body = { expected: issue.body ?? "", value: input.body };
      if (changesLabels)
        edit.labels = { expected: issue.labels || [], value: names(issue.labels, input.addLabels, input.removeLabels) };
      if (changesAssignees)
        edit.assignees = {
          expected: issue.assignees || [],
          value: names(issue.assignees, input.addAssignees, input.removeAssignees),
        };
      if (Object.keys(edit).length) {
        issue = expectUpdated(
          await h.updateGitHubIssue({ action: "edit", ...issueTarget(connection, issue), ...edit }, viewer),
          "editing it",
        );
        applied.push(...Object.keys(edit));
      }
      if (input.state === "closed" && issue.state === "open") {
        issue = await afterEdit(
          () =>
            h.updateGitHubIssue(
              { action: "close", ...issueTarget(connection, issue), reason: input.stateReason ?? "completed" },
              viewer,
            ),
          "closing it",
        );
        applied.push("state");
      } else if (input.state === "open" && issue.state === "closed") {
        issue = await afterEdit(
          () => h.updateGitHubIssue({ action: "reopen", ...issueTarget(connection, issue) }, viewer),
          "reopening it",
        );
        applied.push("state");
      }
      if (statusId !== undefined) {
        issue = await afterEdit(
          () => h.setGitHubIssueStatus({ ...issueTarget(connection, issue), statusId }, viewer),
          "changing its status",
        );
        applied.push("status");
      }
      return { ...issueSummary(issue), applied };
    },

    github_comment_issue: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      assertRepository(connection, input.repository);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const issue = await readIssue(viewer, connection, input.repository, input.number);
        const result = await h.updateGitHubIssue(
          {
            action: "comment",
            ...issueTarget(connection, issue),
            body: input.body,
            expectedCommentCount: issue.discussion?.total ?? 0,
          },
          viewer,
        );
        if (result.state === "posted")
          return { posted: true, commentUrl: result.comment?.url, commentId: result.comment?.id, issueUrl: issue.url };
        if (result.state === "conflict") continue;
        if (result.state === "rejected")
          throw new InternalMcpError(
            "github_unavailable",
            clean(result.message, 400) || "GitHub rejected the comment.",
          );
        throw new InternalMcpError(
          "github_unconfirmed",
          "GitHub did not confirm whether the comment was posted. Read the issue's comments before posting it again.",
        );
      }
      throw new InternalMcpError(
        "github_unavailable",
        "The issue kept changing while the comment was posted. Try again.",
      );
    },

    github_add_issue_attachments: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      return addAttachments(grant, viewer, connection, input);
    },

    github_create_pull_request: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      assertRepository(connection, input.repository);
      if (input.headRepository) assertRepository(connection, input.headRepository);
      const body = [input.body ?? "", input.closes ?? ""].filter(Boolean).join("\n\n");
      const receipt = await h.agentCreatePullRequest(
        {
          connectionId: connection.id,
          repository: input.repository,
          ...(input.headRepository ? { headRepository: input.headRepository } : {}),
          head: input.head,
          base: input.base,
          title: input.title,
          body,
          draft: input.draft === true,
        },
        viewer,
      );
      return {
        repository: input.repository,
        number: receipt.pullRequestNumber,
        url: receipt.url,
        title: clean(receipt.title, 500),
      };
    },

    github_comment_pull_request: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      assertRepository(connection, input.repository);
      const result = await h.agentCommentPullRequest(
        { connectionId: connection.id, repository: input.repository, number: input.number, body: input.body },
        viewer,
      );
      return { posted: true, pullRequestUrl: result.webUrl, commentUrl: result.receipt?.url };
    },

    github_update_pull_request: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      assertRepository(connection, input.repository);
      const result = await h.agentUpdatePullRequest({ ...input, connectionId: connection.id }, viewer);
      return { pullRequestUrl: result.webUrl, applied: result.applied };
    },

    github_pull_request_action: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      assertRepository(connection, input.repository);
      const result = await h.agentPullRequestAction(
        {
          connectionId: connection.id,
          repository: input.repository,
          number: input.number,
          action: input.action === "ready" ? "set_ready" : input.action,
          mergeMethod: input.mergeMethod,
          expectedHeadSha: input.expectedHeadSha,
        },
        viewer,
      );
      return { pullRequestUrl: result.webUrl, action: input.action, outcome: sanitize(result.outcome) };
    },

    github_rerun_workflow: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      const identity = await runIdentity(connection, input);
      const action = input.mode === "all" ? "rerun-all-jobs" : input.mode === "job" ? "rerun-job" : "rerun-failed-jobs";
      return actionsCommand(viewer, { ...identity, action, ...(input.mode === "job" ? { jobId: input.jobId } : {}) });
    },

    github_cancel_workflow_run: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      const identity = await runIdentity(connection, input);
      return actionsCommand(viewer, { ...identity, action: "cancel-run" });
    },

    github_dispatch_workflow: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      assertRepository(connection, input.repository);
      return actionsCommand(viewer, {
        connectionId: connection.id,
        repository: input.repository,
        action: "dispatch",
        workflowId: input.workflowId,
        ref: input.ref,
        inputs: input.inputs ?? {},
      });
    },

    github_update_project_item_field: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      const project = await projectOf(connection, input.projectId, input.viewId);
      const { board, item } = await findBoardItem(viewer, connection, project, input.itemId);
      const field = (board.fields as Loose[]).find(
        (entry) =>
          entry.name.toLowerCase() === input.fieldName.toLowerCase() &&
          Array.isArray(entry.options) &&
          entry.options.length,
      );
      if (!field)
        throw new InternalMcpError("invalid_request", "That project has no single-select field with this name.");
      const target =
        input.optionName === null
          ? null
          : field.options.find((option: Loose) => option.name.toLowerCase() === input.optionName!.toLowerCase());
      if (target === undefined)
        throw new InternalMcpError(
          "invalid_request",
          `The field has no option "${clean(input.optionName ?? "", 100)}". Options: ${field.options.map((option: Loose) => option.name).join(", ")}.`,
        );
      const currentName: string | undefined = item.fields?.[field.name];
      const current = currentName ? field.options.find((option: Loose) => option.name === currentName) : null;
      const result = await h.setGitHubProjectCardField(
        {
          connectionId: connection.id,
          projectId: project.projectId,
          viewId: project.viewId,
          itemId: item.id,
          expectedItemType: item.type,
          ...(item.contentId ? { expectedContentId: item.contentId } : {}),
          fieldId: field.id,
          fieldName: field.name,
          expectedOptionId: current?.id ?? null,
          expectedOptionName: current?.name ?? null,
          targetOptionId: target?.id ?? null,
          targetOptionName: target?.name ?? null,
        },
        viewer,
      );
      if (result.state === "confirmed") return { updated: true, field: field.name, option: target?.name ?? null };
      if (result.state === "conflict")
        throw new InternalMcpError(
          "github_unavailable",
          "The item changed on the board meanwhile. Read the board again.",
        );
      if (result.state === "rejected")
        throw new InternalMcpError(
          "github_unavailable",
          clean(result.rejectionMessage, 300) || "GitHub rejected the change.",
        );
      throw new InternalMcpError(
        "github_unconfirmed",
        "GitHub did not confirm the change. Read the board before retrying.",
      );
    },

    github_start_development: async ({ grant, viewer, input }) => {
      const connection = resolveConnection(grant, input.connectionId);
      return startDevelopment(grant, viewer, connection, input);
    },
  };

  const repositoryOf = (input: Loose): string | undefined =>
    input?.repository ?? input?.destinationRepository ?? input?.issue?.repository;

  return {
    async execute(grant, request, assertGrant) {
      const operation = request.operation as InternalMcpGithubOperation;
      if (!Object.hasOwn(tools, operation))
        throw new InternalMcpError("invalid_request", "Unsupported GitHub operation.");
      const input = request.input as never;
      const viewer = agentViewerId(grant.sessionId);
      const write = WRITE_OPERATIONS.has(operation);
      const request_ = input as Loose;
      const connectionId: string = request_?.connectionId ?? "-";
      const subject = {
        operation,
        workspaceId: grant.workspaceId,
        sessionId: grant.sessionId,
        connectionId,
        repository: repositoryOf(request_),
        number: request_?.number ?? request_?.issueNumber ?? request_?.issue?.number,
      };
      const failureKey = `${connectionId}\u0000${operation}`;
      try {
        assertGrant();
        // The tools act as the agent's own tab: refuse if that session is gone or belongs to another profile.
        if (options.viewerProfile(viewer) !== grant.profileId)
          throw new InternalMcpError("scope_denied", "The agent session is no longer active in this profile.");
        // Everything the call (and a background operation it starts) sends to GitHub is audited as the agent's.
        const result = await runAsGitHubAgent(grant.sessionId, () =>
          (tools[operation] as (ctx: unknown) => Promise<unknown>)({ grant, viewer, input }),
        );
        const previousFailure = failing.get(failureKey);
        if (previousFailure) {
          failing.delete(failureKey);
          log.info("github mcp call recovered", { ...subject, previousCode: previousFailure });
        }
        // A replay did nothing new; an attachment upload is logged when it finishes, not when it is accepted.
        if (write && !LOGGED_ON_COMPLETION.has(operation) && (result as Loose | null)?.replayed !== true)
          log.info("github mcp write", subject);
        return result;
      } catch (error) {
        const mapped = mapError(error);
        // A failed write is always logged. A failed read is routine (not found, rate limit): one warn when it starts
        // failing or its code changes; the first success afterwards logs the recovery.
        if (write || failing.get(failureKey) !== mapped.code) {
          if (!write) {
            if (failing.size >= 500) failing.delete(failing.keys().next().value as string);
            failing.set(failureKey, mapped.code);
          }
          log.warn("github mcp call failed", { ...subject, code: mapped.code, message: mapped.message.slice(0, 200) });
        }
        throw mapped;
      }
    },

    operationGet(scope, operationId) {
      const record = options.operations.get(operationId, scope.profileId);
      if (!record || record.originWorkspaceId !== scope.workspaceId || !GITHUB_OPERATION_KINDS.has(record.kind))
        return null;
      return operationView(record);
    },
  };
}
