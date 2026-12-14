import { GitHubCommentPublishUncertainError } from "../github-comment-publish-error.js";
import { matchesGitHubCommentReservation } from "../github-comment-receipt.js";
import { stripRefsPrefix } from "../shared/provider-utils.js";
import fs from "node:fs/promises";
import path from "node:path";
import type { AppState, WorkspaceState } from "../../shared/types/state.js";
import {
  REVIEW_GIT_OPERATION_CHANNEL,
  REVIEW_GIT_REVIEW_KINDS,
  type ReviewGitReviewInput,
  type ReviewGitOperationEvent,
  type ReviewGitOperationKind,
  type ReviewGitState,
} from "../../shared/review-git-events.js";
import { hasCommit, inspectCheckout, listCommits, lsRemoteRef, type GitRun } from "./inspect.js";
import {
  PRE_PR_IDENTITY_PREFIX,
  fullSourceRef,
  isManagedReviewBranch,
  managedReviewBranchAlias,
  prePrGrantHolds,
  prePrSourceIdentityKey,
  reviewSourceIdentityKey,
  sameRemote,
  sourceBranchName,
} from "../../shared/review-source-identity.js";
import { GITHUB_DRAFT_ANCHOR_HINT, staleAnchorError } from "../../shared/review-draft-anchor.js";
import { sharedReviewGitLocks, type ReviewGitLocks } from "./locks.js";
import {
  REVIEW_GIT_OPERATION_RETENTION_MS,
  createReviewGitOperationRegistry,
  type ReviewGitOperationRecord,
  type ReviewGitOperationRegistry,
} from "./operations.js";
import { reviewCommentPayload } from "./comment-payload.js";
import type { ReviewGitConfirmation, ReviewGitRequester, ReviewGitResult } from "./types.js";
import {
  assertNever,
  requireReviewProvider,
  reviewProviderInfo,
  type ReviewProviderId,
} from "../../shared/review-providers.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyManager = any;

const MAX_DIFF_BYTES = 120_000;
const MAX_CONFLICT_FILE_BYTES = 60_000;
const MAX_LOG = 100;

export interface ReviewGitServiceCtx {
  getState: () => AppState;
  azure: AnyManager;
  github: AnyManager;
  /** Required for a GitLab review workspace; its absence is reported, never routed to another provider. */
  gitlab?: AnyManager;
  gitea?: AnyManager;
  reviewBridgeStore: AnyManager;
  refreshGit: (workspaceId?: string | null) => Promise<void>;
  refreshAzure: () => Promise<unknown>;
  refreshGitHub: () => Promise<unknown>;
  refreshGitLab?: () => Promise<unknown>;
  refreshGitea?: () => Promise<unknown>;
  broadcastState: () => void;
  emit: (channel: string, payload: unknown) => void;
  /** The audit stores a review operation may have written to. */
  auditStores: {
    azure?: AnyManager;
    github?: AnyManager;
    gitlab?: AnyManager;
    gitea?: AnyManager;
    system?: AnyManager;
  };
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
    error(message: string, meta?: Record<string, unknown>): void;
  };
  locks?: ReviewGitLocks;
  now?: () => number;
}

export interface ReviewGitCaller {
  profileId: string;
  requester: ReviewGitRequester;
}

export interface ReviewGitStartInput {
  kind: ReviewGitOperationKind;
  workspaceId: string;
  idempotencyKey?: string;
  confirmation?: ReviewGitConfirmation;
  paths?: string[];
  message?: string;
  /** GitLab `submit-review` / `finish-review` / `discard-review` only. */
  review?: ReviewGitReviewInput;
}

interface Located {
  workspace: WorkspaceState;
  provider: ReviewProviderId;
  manager: AnyManager;
  profileId: string;
}

export type ReviewGitReadInput =
  | { operation: "identity" }
  | { operation: "status" }
  | { operation: "refs"; query?: boolean }
  | { operation: "diff"; scope: "worktree" | "staged" | "head-vs-target" | "head-vs-source"; path?: string }
  | { operation: "history"; range: "head" | "head-vs-target" | "head-vs-source"; limit?: number }
  | { operation: "conflicts" }
  | { operation: "checks" }
  | { operation: "gitlab-resolve-anchor"; filePath: string; lineNumber: number }
  | { operation: "audit-log"; limit?: number; category?: "read" | "write"; operationName?: string };

export interface ReviewGitCommitAnchor {
  commentKey: string;
  filePath: string;
  lineNumber: number;
  lineSide?: string;
}

/**
 * Is a capability still entitled to act? Re-proved against LIVE state on every
 * request: the workspace must still exist, still be linked to the same PR with
 * the same source identity (or, for a quickfix branch without a PR, still be that
 * quickfix branch — or the PR created from exactly it), still be in the profile
 * the capability was minted for (and that profile must still exist), and the tab
 * must still be the same running agent session. A detached or closed tab, a
 * deleted profile, a moved workspace or a changed PR source all end it — for new
 * requests only.
 */
export function isReviewGitGrantLive({
  state,
  grant,
  session,
  agentFor,
  identityKeyFor,
}: {
  state: AppState;
  grant: Readonly<{
    sessionId: string;
    profileId: string;
    workspaceId: string;
    panelId: string;
    prKey: string;
    identityKey: string;
    agent: string;
    command: string;
  }>;
  session: { status?: string; workspaceId?: string; panelId?: string } | undefined;
  agentFor: (panel: { id?: string; title?: string; command?: string }) => string | null;
  identityKeyFor: (workspace: WorkspaceState) => string;
}): boolean {
  const workspace = state.workspaces.find((item) => item.id === grant.workspaceId);
  const prePrGrant = grant.identityKey.startsWith(PRE_PR_IDENTITY_PREFIX);
  if (prePrGrant) {
    if (grant.prKey !== "" || !workspace?.review || !prePrGrantHolds(grant.identityKey, workspace)) return false;
  } else if (!workspace?.review?.prKey || workspace.review.prKey !== grant.prKey) return false;
  const profileId = String(workspace.profileId || "default");
  if (profileId !== grant.profileId || !state.profiles.some((profile) => profile.id === profileId)) return false;
  const panel = workspace.panels.find((item) => item.id === grant.panelId);
  if (!panel || panel.command !== grant.command || agentFor(panel) !== grant.agent) return false;
  if (!prePrGrant && !grantIdentityHolds(grant.identityKey, identityKeyFor(workspace))) return false;
  return Boolean(
    session?.status === "running" && session.workspaceId === grant.workspaceId && session.panelId === grant.panelId,
  );
}

const PARTIAL_IDENTITY_PREFIX = "partial|";

/**
 * A grant minted before the source repository was known (a legacy workspace) is
 * bound to provider, connection, PR and source ref only; the lazy capture of the
 * repository after the first successful operation completes that identity, it
 * does not change it. A grant minted with the full identity must match exactly.
 */
function grantIdentityHolds(grantKey: string, currentKey: string): boolean {
  if (grantKey === currentKey) return true;
  return (
    grantKey.startsWith(PARTIAL_IDENTITY_PREFIX) &&
    currentKey.startsWith(`${grantKey.slice(PARTIAL_IDENTITY_PREFIX.length)}|`)
  );
}

export function createReviewGitService(ctx: ReviewGitServiceCtx) {
  const now = ctx.now ?? (() => Date.now());
  const locks = ctx.locks ?? sharedReviewGitLocks;

  const toEvent = (record: ReviewGitOperationRecord): ReviewGitOperationEvent => ({
    operationId: record.operationId,
    profileId: record.profileId,
    workspaceId: record.workspaceId,
    kind: record.kind,
    source: record.source,
    state: record.state,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    ...(record.state === "failed" ? { error: record.error || "The operation failed." } : {}),
    ...(record.state === "succeeded" ? { result: record.result ?? null } : {}),
  });

  const operations: ReviewGitOperationRegistry = createReviewGitOperationRegistry({
    now,
    onChange(record) {
      try {
        if (record.state === "failed") {
          ctx.log.error("review git operation failed", {
            operationId: record.operationId,
            workspaceId: record.workspaceId,
            profileId: record.profileId,
            kind: record.kind,
            source: record.source,
            err: record.error,
          });
        } else if (record.state === "succeeded") {
          const outcome = (record.result as { status?: string; push?: { status?: string } } | null) || {};
          const status = outcome.push?.status ?? outcome.status ?? "";
          if (status === "blocked" || status === "conflict") {
            ctx.log.warn("review git operation did not run", {
              operationId: record.operationId,
              workspaceId: record.workspaceId,
              kind: record.kind,
              source: record.source,
              status,
            });
          }
        }
        ctx.broadcastState();
        if (record.state !== "running") ctx.emit(REVIEW_GIT_OPERATION_CHANNEL, toEvent(record));
      } catch (error) {
        ctx.log.error("review git operation result could not be published", {
          operationId: record.operationId,
          err: (error as Error)?.message || String(error),
        });
      }
    },
  });

  function managerFor(workspace: WorkspaceState): { provider: Located["provider"]; manager: AnyManager } {
    const info = reviewProviderInfo(workspace.review?.provider);
    if (!info) throw new Error("This workspace is not linked to a supported pull request provider.");
    const managers: Record<ReviewProviderId, AnyManager | undefined> = {
      "azure-devops": ctx.azure,
      github: ctx.github,
      gitlab: ctx.gitlab,
      gitea: ctx.gitea,
    };
    const manager = managers[info.id];
    if (!manager) throw new Error(`${info.label} is not available in this installation.`);
    return { provider: info.id, manager };
  }

  /** Re-read the provider snapshot after a write; each provider has its own refresh. */
  function refreshProvider(provider: ReviewProviderId): Promise<unknown> {
    const refreshers: Record<ReviewProviderId, (() => Promise<unknown>) | undefined> = {
      "azure-devops": ctx.refreshAzure,
      github: ctx.refreshGitHub,
      gitlab: ctx.refreshGitLab,
      gitea: ctx.refreshGitea,
    };
    const refresh = refreshers[provider];
    if (!refresh) throw new Error(`${requireReviewProvider(provider).label} refresh is not available.`);
    return refresh();
  }

  /**
   * Profile-aware lookup: the workspace must exist, be PR-linked (or a quickfix
   * branch that has no PR yet), and belong to the caller's profile.
   */
  function locate(workspaceId: string, profileId: string): Located {
    const workspace = ctx.getState().workspaces.find((item) => item.id === workspaceId);
    if (!workspace?.review || (!workspace.review.prKey && !workspace.quickfix)) {
      throw new Error("Review workspace not found.");
    }
    const workspaceProfile = workspace.profileId || "default";
    if (workspaceProfile !== profileId) {
      throw new Error(`Cross-profile refused: workspace ${workspaceId} is not in profile ${profileId}.`);
    }
    return { workspace, ...managerFor(workspace), profileId: workspaceProfile };
  }

  const gitRunFor =
    (manager: AnyManager): GitRun =>
    (cwd, args, auth) =>
      manager.runGit(cwd, args, { login: auth?.login, token: auth?.token, authUrl: auth?.authUrl });

  /**
   * Stale inline anchors after a history rewrite: mark, never move. The file must
   * still have the line at HEAD; after a rebase (`previousHeadSha` known) a new-side
   * anchor must also still point at the same code, since lines inserted above it
   * would silently attach the comment to different code.
   */
  async function revalidateAnchors(located: Located, previousHeadSha = ""): Promise<void> {
    const { workspace, manager } = located;
    const prKey = workspace.review?.prKey;
    if (!prKey || !ctx.reviewBridgeStore?.markStaleAnchors) return;
    const run = gitRunFor(manager);
    const linesAt = async (rev: string, filePath: string): Promise<string[] | null> => {
      const content = await run(workspace.cwd, ["show", `${rev}:${filePath.replaceAll("\x5c", "/")}`]).then(
        (out) => out.stdout,
        () => null,
      );
      if (content === null) return null;
      return content.length === 0 ? [] : content.replace(/\r?\n$/u, "").split("\n");
    };
    try {
      await ctx.reviewBridgeStore.markStaleAnchors(prKey, async (anchor: ReviewGitCommitAnchor) => {
        const current = await linesAt("HEAD", anchor.filePath);
        if (!current || anchor.lineNumber > current.length) return false;
        if (!previousHeadSha || anchor.lineSide === "old") return true;
        const before = await linesAt(previousHeadSha, anchor.filePath);
        if (!before || anchor.lineNumber > before.length) return true;
        return before[anchor.lineNumber - 1] === current[anchor.lineNumber - 1];
      });
    } catch (error) {
      ctx.log.warn("inline comment anchors could not be revalidated", {
        workspaceId: workspace.id,
        err: (error as Error)?.message || String(error),
      });
    }
  }

  const rewritesHistory = (result: ReviewGitResult): boolean =>
    result.status === "reset" ||
    result.status === "rebased" ||
    result.status === "continued" ||
    result.status === "skipped";

  /**
   * Where a continue/skip starts from: a paused rebase's start is only in ORIG_HEAD
   * (HEAD is mid-rebase), anything else (cherry-pick, revert, merge) never sets it
   * reliably, so the HEAD before the step is captured explicitly.
   */
  async function headBeforeContinuation(located: Located): Promise<string> {
    const run = gitRunFor(located.manager);
    const cwd = located.workspace.cwd;
    const rebasing = await Promise.all(
      ["rebase-merge", "rebase-apply"].map((name) =>
        run(cwd, ["rev-parse", "--git-path", name]).then(
          (out) =>
            fs.stat(path.resolve(cwd, out.stdout.trim())).then(
              () => true,
              () => false,
            ),
          () => false,
        ),
      ),
    ).then((found) => found.some(Boolean));
    return run(cwd, ["rev-parse", "--verify", rebasing ? "ORIG_HEAD" : "HEAD"]).then(
      (out) => out.stdout.trim(),
      () => "",
    );
  }

  const headBeforeRewrite = (result: ReviewGitResult, continuationBase: string): string =>
    result.status === "reset" || result.status === "rebased" ? String(result.previousHeadSha || "") : continuationBase;

  /** A refusal or a proposal changed nothing on the provider — an agent's first call only describes. */
  const providerUnchanged = (result: ReviewGitResult): boolean =>
    result.status === "blocked" || result.status === "confirm-required";

  async function afterOperation(located: Located, result: ReviewGitResult): Promise<void> {
    await ctx.refreshGit(located.workspace.id);
    if (!providerUnchanged(result)) {
      await refreshProvider(located.provider);
    }
    ctx.broadcastState();
  }

  /**
   * GitLab publishes each queued draft on its own, journals a receipt per item and reports a state per item
   * (published / needs-anchor / verify-on-gitlab / failed) with a link; see `gitlab-publish.ts`. An unreadable
   * merge request leaves every draft queued and is reported as one failure.
   */
  async function publishGitLabDrafts(located: Located, requester: ReviewGitRequester) {
    const { workspace, manager } = located;
    const prKey = workspace.review!.prKey;
    try {
      const result = await manager.publishReviewDrafts({
        action: "queued",
        prKey,
        callerProfileId: located.profileId,
      });
      const problems = result.failed.length;
      ctx.log.info("review drafts published", {
        workspaceId: workspace.id,
        requester: requester.source,
        published: result.published.length,
        problems,
      });
      return {
        attempted: true,
        published: result.published,
        failed: result.failed,
        items: result.items,
        operationId: result.operationId,
      };
    } catch (error) {
      ctx.log.warn("review drafts could not be published", {
        workspaceId: workspace.id,
        err: (error as Error)?.message || String(error),
      });
      return {
        attempted: true,
        published: [] as string[],
        failed: [{ commentKey: "", error: (error as Error)?.message || String(error), state: "failed" }],
      };
    }
  }

  async function publishDrafts(
    located: Located,
    requester: ReviewGitRequester,
    push: Extract<ReviewGitResult, { status: "pushed" | "up-to-date" }>,
  ) {
    const { workspace, manager, provider } = located;
    const prKey = workspace.review!.prKey;
    if (provider === "gitlab") return publishGitLabDrafts(located, requester);
    const published: string[] = [];
    const failed: Array<{ commentKey: string; error: string }> = [];
    const run = async (entry: Record<string, unknown>) => {
      const commentKey = String(entry.commentKey || "");
      try {
        const comment = (entry.comment || {}) as {
          anchorStale?: boolean;
          filePath?: string;
          lineNumber?: number;
          lineSide?: string;
          githubDiffAnchor?: { headSha?: string };
        };
        const stale = staleAnchorError(comment);
        if (stale) throw new Error(stale);
        if (provider === "github") {
          const inline = entry.remoteThreadId == null && (comment.filePath || comment.lineNumber != null);
          if (inline && (!push.headSha || comment.githubDiffAnchor?.headSha !== push.headSha)) {
            throw new Error(`This inline draft does not match the pushed GitHub revision. ${GITHUB_DRAFT_ANCHOR_HINT}`);
          }
          const receipt = await manager.addPullRequestComment({
            prKey,
            body: entry.body,
            threadId: entry.remoteThreadId,
            filePath: comment.filePath,
            lineNumber: comment.lineNumber,
            lineSide: comment.lineSide,
            diffAnchor: comment.githubDiffAnchor,
            viewerProfileId: located.profileId,
            ...(typeof entry.reservedOperationId === "string" && { reservedOperationId: entry.reservedOperationId }),
            ...(inline && push.status === "pushed" && push.liveSha && { previousPushedHeadSha: push.liveSha }),
          });
          if (
            typeof entry.reservedOperationId === "string" &&
            !matchesGitHubCommentReservation(receipt, entry.reservedOperationId, prKey)
          ) {
            throw new GitHubCommentPublishUncertainError();
          }
          published.push(commentKey);
          return receipt;
        }
        await manager.addPullRequestComment(reviewCommentPayload(provider, prKey, entry));
        published.push(commentKey);
        return { publishedAt: new Date(now()).toISOString(), threadId: entry.remoteThreadId };
      } catch (error) {
        failed.push({ commentKey, error: (error as Error)?.message || String(error) });
        throw error;
      }
    };
    try {
      await ctx.reviewBridgeStore.syncPendingDrafts(prKey, run);
    } catch (error) {
      failed.push({ commentKey: "", error: (error as Error)?.message || String(error) });
    }
    ctx.log.info("review drafts published", { workspaceId: workspace.id, requester: requester.source });
    return { attempted: true, published, failed };
  }

  /** The GitLab "Send as review" flow and its recovery. A failure after a step is reported, never swallowed. */
  async function runGitLabReview(
    kind: (typeof REVIEW_GIT_REVIEW_KINDS)[number],
    located: Located,
    input: ReviewGitStartInput,
  ): Promise<Record<string, unknown>> {
    const { workspace, manager } = located;
    const prKey = workspace.review!.prKey;
    const review = input.review || {};
    const base = { prKey, callerProfileId: located.profileId };
    let result: Awaited<ReturnType<AnyManager["publishReviewDrafts"]>>;
    if (kind === "submit-review") {
      result = await manager.publishReviewDrafts({
        ...base,
        action: "submit",
        decision: review.decision || "none",
        expectedSha: review.expectedSha || "",
        note: review.note,
      });
    } else {
      result = await manager.publishReviewDrafts({
        ...base,
        action: kind === "finish-review" ? "finish" : "discard",
        operationId: review.operationId || "",
      });
    }
    ctx.log.info("gitlab review operation finished", {
      workspaceId: workspace.id,
      kind,
      state: result.state,
      items: result.items.length,
      bulk: result.bulk?.state,
      approve: result.approve?.state,
    });
    const attention = result.state !== "done";
    return {
      kind,
      status: attention ? "needs-attention" : "completed",
      message: attention
        ? "The review needs attention: see the result of each step."
        : kind === "discard-review"
          ? "The review was discarded."
          : "The review was sent.",
      review: result,
    };
  }

  async function execute(
    kind: ReviewGitOperationKind,
    located: Located,
    input: ReviewGitStartInput,
    requester: ReviewGitRequester,
  ): Promise<unknown> {
    const { workspace, manager } = located;
    const common = { workspace, requester };
    const mcp = requester.source === "mcp";
    let result: ReviewGitResult;
    let continuationBase = "";
    switch (kind) {
      case "fetch":
        result = await manager.fetchReviewWorkspace(common);
        break;
      case "refresh":
        result = await manager.syncReviewWorkspace({ ...common, confirmation: input.confirmation });
        break;
      case "rebase":
        result = await manager.rebaseReviewWorkspace({ ...common, confirmation: input.confirmation, askFirst: !mcp });
        break;
      case "push":
      case "force-push":
        result = await manager.pushReviewWorkspace({
          ...common,
          force: kind === "force-push",
          confirmation: input.confirmation,
          // A fast-forward push replaces nothing; only an agent's force push must be proposed first.
          requireProposal: mcp && kind === "force-push",
        });
        break;
      case "push-and-publish":
      case "force-push-and-publish": {
        const push = (await manager.pushReviewWorkspace({
          ...common,
          force: kind === "force-push-and-publish",
          confirmation: input.confirmation,
          requireProposal: mcp && kind === "force-push-and-publish",
        })) as ReviewGitResult;
        const pushed = push.status === "pushed" || push.status === "up-to-date";
        const publish = pushed
          ? await publishDrafts(located, requester, push)
          : { attempted: false, published: [] as string[], failed: [] as Array<{ commentKey: string; error: string }> };
        // A failed refresh must not turn a completed provider write into a failed operation.
        try {
          await afterOperation(located, push);
        } catch (error) {
          if (!pushed) throw error;
          ctx.log.warn("Review push completed but the follow-up refresh failed", { workspaceId: workspace.id });
          return { kind, push, publish, refreshWarning: "Could not refresh the pull request after pushing." };
        }
        return { kind, push, publish };
      }
      case "submit-review":
      case "finish-review":
      case "discard-review": {
        const review = await runGitLabReview(kind, located, input);
        // Nothing in the checkout changed: only the provider is re-read.
        await refreshProvider(located.provider);
        ctx.broadcastState();
        return review;
      }
      case "stage":
      case "unstage":
      case "commit":
      case "continue":
      case "skip":
      case "abort": {
        const engine = manager.getReviewGitEngine();
        const subject = manager.buildReviewSubject(workspace);
        if (kind === "continue" || kind === "skip") continuationBase = await headBeforeContinuation(located);
        if (kind === "stage") result = await engine.stage(subject, requester, input.paths || []);
        else if (kind === "unstage") result = await engine.unstage(subject, requester, input.paths || []);
        else if (kind === "commit") result = await engine.commit(subject, requester, input.message || "");
        else if (kind === "continue") result = await engine.continueOperation(subject, requester);
        else if (kind === "skip") result = await engine.skipOperation(subject, requester, input.confirmation);
        else result = await engine.abortOperation(subject, requester, input.confirmation);
        break;
      }
      default:
        throw new Error(`Unsupported review Git operation: ${String(kind)}`);
    }
    if (rewritesHistory(result)) await revalidateAnchors(located, headBeforeRewrite(result, continuationBase));
    await afterOperation(located, result);
    return result;
  }

  /**
   * Validate and authorize synchronously (a throw is an immediate error for the
   * caller), start the work without awaiting it and answer at once. After the
   * start the run does not depend on the caller: it keeps going when the phone
   * session ends, the window switches profile, or an agent capability is revoked.
   */
  function start(input: ReviewGitStartInput, caller: ReviewGitCaller): { started: true; operationId: string } {
    const located = locate(input.workspaceId, caller.profileId);
    // Building the subject proves the connection and PAT exist before anything starts.
    const subject = located.manager.buildReviewSubject(located.workspace);
    if (subject.prePr && (input.kind === "push-and-publish" || input.kind === "force-push-and-publish")) {
      throw new Error("There is no pull request yet, so there are no draft comments to publish. Use push.");
    }
    if ((REVIEW_GIT_REVIEW_KINDS as readonly string[]).includes(input.kind)) {
      if (caller.requester.source !== "ui") throw new Error("Only a person can send a review.");
      if (located.provider !== "gitlab") throw new Error("Send as review is available for GitLab merge requests only.");
      if (subject.prePr) throw new Error("There is no merge request yet, so there is nothing to send as a review.");
      if (input.kind === "submit-review" && input.review?.decision && input.review.decision !== "none") {
        if (!input.review.expectedSha) throw new Error("The merge request head SHA is required for a decision.");
      }
      if (input.kind !== "submit-review" && !input.review?.operationId) throw new Error("The review id is required.");
    }
    if ((input.kind === "stage" || input.kind === "unstage") && !input.paths?.length) {
      throw new Error("At least one path is required.");
    }
    if (input.kind === "commit" && !String(input.message || "").trim()) {
      throw new Error("A commit message is required.");
    }
    const running = operations
      .running(located.profileId)
      .find(
        (record) =>
          record.workspaceId === located.workspace.id &&
          record.kind === input.kind &&
          !input.idempotencyKey &&
          !input.confirmation &&
          !input.review,
      );
    if (running) return { started: true, operationId: running.operationId };

    const requester: ReviewGitRequester = { ...caller.requester };
    const { operation } = operations.start({
      profileId: located.profileId,
      workspaceId: located.workspace.id,
      kind: input.kind,
      source: requester.source,
      idempotencyKey: input.idempotencyKey,
      run: (operationId) => execute(input.kind, located, input, { ...requester, operationId }),
    });
    return { started: true, operationId: operation.operationId };
  }

  function lookup(operationId: string, profileId: string, workspaceId?: string) {
    const found = operations.get(operationId, { profileId, workspaceId });
    if (!found.found) {
      return {
        status: "unavailable" as const,
        reason: found.reason,
        message:
          found.reason === "expired"
            ? "This operation finished more than 24 hours ago and its result is no longer kept."
            : "No such operation for this workspace.",
      };
    }
    const event = toEvent(found.operation);
    return { status: event.state, operation: event };
  }

  function stateFor(): ReviewGitState {
    const cutoff = now() - REVIEW_GIT_OPERATION_RETENTION_MS;
    const all = [...allProfiles()].map(toEvent);
    return {
      running: all.filter((event) => event.state === "running"),
      lastRuns: all.filter(
        (event) => event.state !== "running" && event.finishedAt && Date.parse(event.finishedAt) >= cutoff,
      ),
    };
  }

  function allProfiles(): ReviewGitOperationRecord[] {
    const profiles = new Set<string>();
    for (const workspace of ctx.getState().workspaces) profiles.add(workspace.profileId || "default");
    return [...profiles].flatMap((profileId) => operations.listForProfile(profileId));
  }

  // ---------------------------------------------------------------------------
  // Read tools
  // ---------------------------------------------------------------------------

  function clip(text: string, max = MAX_DIFF_BYTES): { text: string; truncated: boolean } {
    return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
  }

  function safeRelative(file: string): string {
    const normalized = String(file || "").replace(/\\/gu, "/");
    if (
      !normalized ||
      normalized.startsWith("/") ||
      /^[a-z]:/iu.test(normalized) ||
      normalized.split("/").includes("..")
    ) {
      throw new Error(`"${file}" is not a repository-relative path.`);
    }
    return normalized;
  }

  async function read(input: ReviewGitReadInput, workspaceId: string, profileId: string): Promise<unknown> {
    const located = locate(workspaceId, profileId);
    const { workspace, manager } = located;
    const review = workspace.review!;
    const run = gitRunFor(manager);
    const cwd = workspace.cwd;
    const liveSubject = manager.buildReviewSubject(workspace);
    const prePr = Boolean(liveSubject.prePr);
    const sourceRefName = prePr ? liveSubject.sourceRefName : review.pullRequest?.sourceRefName;
    const sourceBranch = sourceBranchName(sourceRefName);
    const targetBranch = stripRefsPrefix(liveSubject.targetRefName);
    const git = async (args: string[]) => (await run(cwd, args)).stdout;

    switch (input.operation) {
      case "identity":
        if (prePr) {
          return {
            workspaceId: workspace.id,
            profileId,
            provider: review.provider,
            kind: "quickfix-branch",
            prKey: null,
            pullRequestId: null,
            note: "This quickfix branch has no pull request yet.",
            role: "author",
            targetRepository: { name: liveSubject.sourceRepository?.name, remoteUrl: liveSubject.targetRemoteUrl },
            sourceRepository: {
              fullName: liveSubject.sourceRepository?.fullName,
              remoteUrl: liveSubject.sourceRepository?.remoteUrl,
              sameAsTarget: true,
              writableByConnection: null,
            },
            sourceRef: liveSubject.sourceRefName,
            targetRef: liveSubject.targetRefName,
            expectedLocalBranches: [sourceBranch],
            sourceBaselineSha: liveSubject.baselineSha || null,
            sourceIdentity: liveSubject.identityKey || null,
            checkoutMode: review.checkout?.mode ?? null,
          };
        }
        return {
          workspaceId: workspace.id,
          profileId,
          provider: review.provider,
          prKey: review.prKey,
          pullRequestId: review.pullRequest?.id ?? null,
          title: review.pullRequest?.title ?? "",
          role: review.role,
          targetRepository: review.repository
            ? { name: review.repository.name, remoteUrl: review.repository.remoteUrl }
            : null,
          sourceRepository: review.sourceRepository
            ? {
                fullName: review.sourceRepository.fullName,
                remoteUrl: review.sourceRepository.remoteUrl,
                sameAsTarget: review.sourceRepository.sameAsTarget,
                writableByConnection: review.sourceRepository.canPush,
              }
            : null,
          sourceRef: review.pullRequest?.sourceRefName,
          targetRef: liveSubject.targetRefName,
          expectedLocalBranches: [
            managedReviewBranchAlias(
              review.pullRequest?.id ?? "",
              review.pullRequest?.sourceRefName || "",
              review.provider,
            ),
            sourceBranch,
          ],
          sourceBaselineSha: review.sourceBaselineSha || null,
          sourceIdentity: reviewSourceIdentityKey(review) || null,
          checkoutMode: review.checkout?.mode ?? null,
        };
      case "status": {
        const facts = await inspectCheckout(run, cwd);
        const conflicts = facts.operation ? await manager.getReviewGitEngine().conflictedPaths(cwd) : [];
        const onPullRequestBranch = prePr
          ? !facts.detached && facts.branch === sourceBranch
          : !facts.detached &&
            (isManagedReviewBranch(
              facts.branch,
              review.pullRequest?.id ?? "",
              review.pullRequest?.sourceRefName || "",
              review.provider,
            ) ||
              facts.branch === sourceBranch);
        return {
          headSha: facts.headSha,
          branch: facts.branch || null,
          detached: facts.detached,
          onPullRequestBranch,
          operationInProgress: facts.operation,
          conflictedPaths: conflicts,
          staged: facts.dirty.staged,
          unstaged: facts.dirty.unstaged,
          untracked: facts.dirty.untracked,
          conflicted: facts.dirty.conflicted,
          changedPaths: facts.dirty.paths.slice(0, 500),
          shallow: facts.shallow,
          sourceBaselineSha: liveSubject.baselineSha || null,
        };
      }
      case "refs": {
        const facts = await inspectCheckout(run, cwd);
        const targetTracksOrigin =
          !liveSubject.targetRemoteUrl ||
          sameRemote(facts.originUrl, liveSubject.targetRemoteUrl, liveSubject.remoteIdentity);
        // A fork checkout's origin is the base repository: its same-named branch is not the source.
        const sourceRepo = liveSubject.sourceRepository;
        const sourceTracksOrigin =
          sourceRepo?.sameAsTarget === true
            ? targetTracksOrigin
            : !!sourceRepo?.remoteUrl && sameRemote(facts.originUrl, sourceRepo.remoteUrl, liveSubject.remoteIdentity);
        const trackingSource = sourceTracksOrigin
          ? await git(["rev-parse", "--verify", "-q", `refs/remotes/origin/${sourceBranch}`]).then(
              (out) => out.trim(),
              () => "",
            )
          : "";
        const trackingTarget = targetTracksOrigin
          ? await git(["rev-parse", "--verify", "-q", `refs/remotes/origin/${targetBranch}`]).then(
              (out) => out.trim(),
              () => "",
            )
          : "";
        const subject = liveSubject;
        let live: { source: string | null; target: string | null } | undefined;
        if (input.query) {
          const remote = subject.sourceRepository?.remoteUrl || "origin";
          live = {
            source: await lsRemoteRef(run, cwd, remote, `refs/heads/${sourceBranch}`, subject.auth).catch(() => null),
            target: await lsRemoteRef(
              run,
              cwd,
              targetTracksOrigin ? "origin" : liveSubject.targetRemoteUrl,
              `refs/heads/${targetBranch}`,
              subject.auth,
            ).catch(() => null),
          };
        }
        return {
          headSha: facts.headSha,
          branch: facts.branch || null,
          sourceRef: sourceRefName,
          targetRef: liveSubject.targetRefName,
          trackingSourceSha: trackingSource || null,
          trackingTargetSha: trackingTarget || null,
          sourceBaselineSha: liveSubject.baselineSha || null,
          ...(live ? { live } : {}),
          note: "Tracking refs are local caches and can be stale; refresh/push re-query the live source.",
        };
      }
      case "diff": {
        const file = input.path ? safeRelative(input.path) : "";
        const pathArgs = file ? ["--", file] : [];
        const base = ["--literal-pathspecs", "diff", "--no-color", "--no-ext-diff"];
        let args: string[];
        if (input.scope === "worktree") args = [...base, ...pathArgs];
        else if (input.scope === "staged") args = [...base, "--cached", ...pathArgs];
        else if (input.scope === "head-vs-target")
          args = [...base, `${await liveTargetCommit(located, run)}...HEAD`, ...pathArgs];
        else args = [...base, `${await liveSourceCommit(located, run)}...HEAD`, ...pathArgs];
        const out = clip(await git(args));
        return { scope: input.scope, path: file || null, diff: out.text, truncated: out.truncated };
      }
      case "history": {
        const limit = Math.min(Math.max(Number(input.limit) || 30, 1), MAX_LOG);
        const range =
          input.range === "head-vs-target"
            ? `${await liveTargetCommit(located, run)}..HEAD`
            : input.range === "head-vs-source"
              ? `${await liveSourceCommit(located, run)}..HEAD`
              : "HEAD";
        const commits = await listCommits(run, cwd, range, limit);
        return { range: input.range, total: commits.total, commits: commits.commits };
      }
      case "conflicts": {
        const paths = await manager.getReviewGitEngine().conflictedPaths(cwd);
        const files = [];
        for (const file of paths.slice(0, 20)) {
          const absolute = path.join(cwd, safeRelative(file));
          const raw = await fs.readFile(absolute, "utf8").catch(() => "");
          const clipped = clip(raw, MAX_CONFLICT_FILE_BYTES);
          files.push({ path: file, content: clipped.text, truncated: clipped.truncated });
        }
        const facts = await inspectCheckout(run, cwd);
        return { operationInProgress: facts.operation, conflictedPaths: paths, files };
      }
      case "checks": {
        if (prePr) return { prKey: null, checks: null, note: "There is no pull request yet, so there are no checks." };
        // The inbox summary (findSummary) carries no checks; the synced detail does.
        const candidates = [
          manager.snapshot?.pullRequests?.[review.prKey],
          manager.findSummary?.(review.prKey),
        ] as Array<{ checks?: unknown } | undefined>;
        const summary = candidates.find((candidate) => candidate?.checks != null);
        return {
          prKey: review.prKey,
          checks: summary?.checks ?? null,
          note: "Read-only snapshot from the last provider sync.",
        };
      }
      case "gitlab-resolve-anchor": {
        if (located.provider !== "gitlab" || prePr) {
          return { ok: false, message: "Inline anchors are resolved for GitLab merge requests only." };
        }
        try {
          const anchor = await manager.resolveAgentDraftAnchor(review.prKey, {
            filePath: input.filePath,
            lineNumber: input.lineNumber,
          });
          return { ok: true, anchor };
        } catch (error) {
          return { ok: false, message: (error as Error)?.message || "The line could not be anchored." };
        }
      }
      case "audit-log": {
        const limit = Math.min(Math.max(Number(input.limit) || 20, 1), 100);
        const entries: Array<Record<string, unknown>> = [];
        const auditStores: Record<ReviewProviderId, AnyManager | undefined> = {
          "azure-devops": ctx.auditStores.azure,
          github: ctx.auditStores.github,
          gitlab: ctx.auditStores.gitlab,
          gitea: ctx.auditStores.gitea,
        };
        const providerStore = auditStores[located.provider];
        if (providerStore?.query) {
          const result = providerStore.query({
            connectionId: review.connectionId,
            resourceType: "git",
            resourceId: workspace.id,
            category: input.category,
            operation: input.operationName,
            limit,
          });
          entries.push(...(result.entries as Array<Record<string, unknown>>));
        }
        if (ctx.auditStores.system?.query) {
          const result = ctx.auditStores.system.query({
            connectionId: `system-${workspace.id}`,
            category: input.category,
            operation: input.operationName,
            limit,
          });
          entries.push(...(result.entries as Array<Record<string, unknown>>));
        }
        entries.sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
        return {
          total: entries.length,
          entries: entries.slice(0, limit).map((entry) => ({
            timestamp: entry.timestamp,
            operation: entry.operation,
            category: entry.category,
            success: entry.success,
            errorMessage: entry.errorMessage,
            durationMs: entry.durationMs,
            summary: entry.summary,
            operationId: entry.operationId || undefined,
            details: parseDetails(entry.details),
            expectedRef: entry.expectedRef || undefined,
            previousRemoteRef: entry.previousRemoteRef || undefined,
            newRemoteRef: entry.newRemoteRef || undefined,
          })),
        };
      }
      default:
        throw new Error("Unsupported review Git read.");
    }
  }

  /**
   * The PR source's commit as the server has it right now, asked of the verified
   * SOURCE repository (a fork is not origin) — never a tracking ref that may be
   * stale or point at another repository. It must already be in the checkout to
   * be diffed; refresh / fetch bring it in.
   */
  async function liveSourceCommit(located: Located, run: GitRun): Promise<string> {
    const { workspace, manager } = located;
    const cwd = workspace.cwd;
    const subject = manager.buildReviewSubject(workspace);
    const facts = await inspectCheckout(run, cwd);
    const repo = subject.sourceRepository;
    const remote =
      !repo?.remoteUrl || sameRemote(facts.originUrl, repo.remoteUrl, subject.remoteIdentity)
        ? "origin"
        : repo.remoteUrl;
    const fullRef = fullSourceRef(subject.prePr ? subject.sourceRefName : workspace.review?.pullRequest?.sourceRefName);
    const sha = await lsRemoteRef(run, cwd, remote, fullRef, subject.auth).catch((error: Error) => {
      throw new Error(`Could not query the pull request source branch: ${error.message}`, { cause: error });
    });
    if (!sha && subject.prePr) throw new Error("The quickfix branch is not on its remote yet. Use push to publish it.");
    if (!sha) throw new Error("The pull request source branch no longer exists on its remote.");
    if (!(await hasCommit(run, cwd, sha))) {
      throw new Error(
        `The live source commit ${sha.slice(0, 8)} is not in this checkout yet. Run review_git_refresh first.`,
      );
    }
    return sha;
  }

  /** The live tip of the TARGET branch in the target repository (not a possibly stale or fork-tracking ref). */
  async function liveTargetCommit(located: Located, run: GitRun): Promise<string> {
    const { workspace, manager } = located;
    const cwd = workspace.cwd;
    const subject = manager.buildReviewSubject(workspace);
    const targetBranch = stripRefsPrefix(subject.targetRefName);
    if (!targetBranch) throw new Error("The pull request's target branch is unknown.");
    const facts = await inspectCheckout(run, cwd);
    const remote =
      !subject.targetRemoteUrl || sameRemote(facts.originUrl, subject.targetRemoteUrl, subject.remoteIdentity)
        ? "origin"
        : subject.targetRemoteUrl;
    const sha = await lsRemoteRef(run, cwd, remote, `refs/heads/${targetBranch}`, subject.auth).catch(
      (error: Error) => {
        throw new Error(`Could not query the pull request target branch: ${error.message}`, { cause: error });
      },
    );
    if (!sha) throw new Error(`The target branch ${targetBranch} no longer exists on its remote.`);
    if (!(await hasCommit(run, cwd, sha))) {
      throw new Error(
        `The live target commit ${sha.slice(0, 8)} is not in this checkout yet. Run review_git_rebase first.`,
      );
    }
    return sha;
  }

  function parseDetails(raw: unknown): unknown {
    if (typeof raw !== "string" || !raw) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  }

  return {
    operations,
    locks,
    locate,
    start,
    lookup,
    read,
    stateFor,
    /** Digest of a workspace's PR/source identity, used to bind agent capabilities. */
    identityKeyFor(workspace: WorkspaceState): string {
      const review = workspace.review;
      return (
        prePrSourceIdentityKey(workspace) ||
        reviewSourceIdentityKey(review) ||
        [
          "partial",
          review?.provider || "",
          review?.connectionId || "",
          review?.prKey || "",
          fullSourceRef(review?.pullRequest?.sourceRefName),
        ].join("|")
      );
    },
  };
}

export type ReviewGitService = ReturnType<typeof createReviewGitService>;
