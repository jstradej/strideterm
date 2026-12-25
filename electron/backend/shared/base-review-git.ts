import { createReviewGitEngine, type ReviewGitEngine } from "../review-git/engine.js";
import { connectionGitAuthScopes } from "./git-auth-utils.js";
import {
  fullSourceRef,
  prePrSourceIdentityKey,
  reviewSourceIdentityKey,
  type RemoteIdentityOptions,
} from "../../shared/review-source-identity.js";
import type { ReviewInfo, ReviewSourceRepository } from "../../shared/types/state.js";
import type {
  ReviewGitConfirmation,
  ReviewGitRequester,
  ReviewGitResult,
  ReviewGitSubject,
} from "../review-git/types.js";
import type { BaseProviderManager } from "./base-manager.js";
import type { SnapshotConnection, ReviewWorkspaceRef, ReviewWorkspaceSyncResult } from "./base-manager-types.js";

export function getReviewGitEngine(this: BaseProviderManager): ReviewGitEngine {
  if (!this.reviewGitEngine) {
    this.reviewGitEngine = createReviewGitEngine({
      git: (cwd, args, auth) => this.runGit(cwd, args, auth),
      locks: this.reviewGitLocks,
      audit: this.createReviewGitAudit(),
      persistBaseline: async (subject, sha) => {
        if (!this.reviewMetadataStore) throw new Error("No review metadata store is configured.");
        if (subject.prePr) {
          await this.reviewMetadataStore.updateReview(subject.workspaceId, {
            sourceBaselineSha: sha,
            expectedIdentityKey: subject.identityKey || "",
          });
          return;
        }
        await this.reviewMetadataStore.updateReview(subject.workspaceId, {
          sourceBaselineSha: sha,
          ...(subject.sourceRepository ? { sourceRepository: subject.sourceRepository } : {}),
          expectedIdentityKey: reviewSourceIdentityKey({
            provider: subject.provider,
            connectionId: subject.connectionId,
            prKey: subject.prKey,
            pullRequest: { sourceRefName: subject.sourceRefName } as ReviewInfo["pullRequest"],
            sourceRepository: subject.sourceRepository,
          }),
        });
      },
      log: this.log,
      now: this.now,
    });
  }
  return this.reviewGitEngine;
}

export function createReviewGitAudit(this: BaseProviderManager) {
  const writeKinds = new Set([
    "push",
    "force-push",
    "sync-reset",
    "sync-merge",
    "rebase",
    "commit",
    "stage",
    "unstage",
    "continue",
    "skip",
    "abort",
  ]);
  return {
    begin: (entry: {
      operationId: string;
      kind: string;
      subject: ReviewGitSubject;
      requester: ReviewGitRequester;
      refs: Record<string, string>;
    }): unknown | null => {
      const store = this.auditLogStore;
      if (!store?.insertEntry) return null;
      const { subject, requester } = entry;
      const connection = this.findConnection(subject.connectionId) as
        (SnapshotConnection & { orgUrl?: string; hostUrl?: string; baseUrl?: string; label?: string }) | null;
      const id = store.insertEntry({
        timestamp: new Date(this.now()).toISOString(),
        connectionId: subject.connectionId,
        organization: String(
          connection?.orgUrl || connection?.hostUrl || connection?.baseUrl || connection?.label || "",
        ),
        project: "",
        operation: `git${entry.kind.charAt(0).toUpperCase()}${entry.kind.slice(1)}`,
        category: writeKinds.has(entry.kind) ? "write" : "read",
        method: "GIT",
        url: "",
        statusCode: null,
        success: false,
        errorMessage: "started; outcome not yet recorded",
        durationMs: null,
        resourceType: "git",
        resourceId: subject.workspaceId,
        summary: `git ${entry.kind} (${subject.prePr ? "quickfix branch" : "review workspace"})`,
        userInitiated: requester.source === "ui",
        operationId: entry.operationId,
        details: JSON.stringify({
          workspaceId: subject.workspaceId,
          profileId: subject.profileId,
          provider: subject.provider,
          prKey: subject.prKey,
          connectionId: subject.connectionId,
          sourceRef: subject.sourceRefName,
          sourceRepository: subject.sourceRepository?.fullName || subject.sourceRepository?.remoteUrl || "",
          requester: {
            source: requester.source,
            agent: requester.agent || "",
            panelId: requester.panelId || "",
            reportedConsent: requester.consent || "",
          },
          refs: entry.refs,
          outcome: "started",
        }),
      });
      return id === null || id === undefined ? null : { id, startedAt: this.now() };
    },
    finish: (
      handle: unknown,
      outcome: { success: boolean; outcome: string; errorMessage?: string; refs?: Record<string, string> },
    ) => {
      const store = this.auditLogStore;
      const { id, startedAt } = handle as { id: number; startedAt: number };
      if (!store?.finishEntry) return false;
      return store.finishEntry(id, {
        success: outcome.success,
        errorMessage: outcome.errorMessage || null,
        durationMs: this.now() - startedAt,
        details: { outcome: outcome.outcome, ...(outcome.refs ? { resultRefs: outcome.refs } : {}) },
      });
    },
  };
}

/** Build the engine's view of one PR-linked checkout from persisted state plus the live provider snapshot. */
/** GitLab remotes fold onto one identity only with the connection's host (relative-URL prefix, SSH host). */
export function remoteIdentityFor(this: BaseProviderManager, connection: object): RemoteIdentityOptions | undefined {
  if (this.providerLabel !== "gitlab") return undefined;
  const { hostUrl, sshHost } = connection as { hostUrl?: string; sshHost?: string };
  return hostUrl ? { gitlabHosts: [{ hostUrl, ...(sshHost ? { sshHost } : {}) }] } : undefined;
}

export function reviewSubjectBasics(this: BaseProviderManager, workspace: ReviewWorkspaceRef, connectionId: string) {
  const connection = this.findConnection(connectionId);
  if (!connection) throw new Error(this.connectionNotFoundMessage);
  // Profile-aware: a workspace never borrows the credentials of another profile's connection.
  const connectionProfile = (connection as { profileId?: string }).profileId;
  const workspaceProfile = workspace.profileId || "default";
  if (connectionProfile && connectionProfile !== workspaceProfile) {
    throw new Error(
      `Cross-profile refused: connection ${connection.id} is in profile ${connectionProfile}, the workspace is in ${workspaceProfile}.`,
    );
  }
  const token = this.credentialStore.getSecret(connection.tokenRef || "");
  if (!token) throw new Error("PAT is missing.");
  const cwd = workspace.cwd || "";
  if (!cwd) throw new Error("Review workspace has no working directory.");
  return {
    cwd,
    // The token's scope comes from the stored connection, never from the review's repository URLs: those are
    // workspace metadata, and a URL on another host must get no credentials.
    auth: {
      login: connection.login,
      token,
      authUrl: connectionGitAuthScopes(connection as { orgUrl?: string }, this.providerLabel),
    },
    remoteIdentity: this.remoteIdentityFor(connection),
  };
}

/**
 * The engine's view of a quickfix branch that has no pull request yet, from the
 * quickfix record alone: the branch name recorded at creation (never the live
 * checkout's), the repository as both source and target, the base branch as
 * target. A quickfix that predates the recorded branch name has no subject.
 */
export function buildPrePrSubject(this: BaseProviderManager, workspace: ReviewWorkspaceRef): ReviewGitSubject {
  const quickfix = workspace.quickfix;
  const identityKey = prePrSourceIdentityKey(workspace);
  if (!quickfix || !identityKey) {
    throw new Error(
      "This quickfix workspace has no recorded branch (it was created before that was kept), so its Git tools are unavailable.",
    );
  }
  const baseBranch = String(quickfix.baseBranch || "").trim();
  if (!baseBranch) throw new Error("This quickfix workspace has no recorded base branch.");
  const { cwd, auth, remoteIdentity } = this.reviewSubjectBasics(workspace, quickfix.connectionId || "");
  const remoteUrl = String(quickfix.remoteUrl || "");
  return {
    workspaceId: workspace.id,
    profileId: workspace.profileId || "default",
    cwd,
    provider: workspace.review?.provider || this.providerLabel,
    connectionId: quickfix.connectionId || "",
    prKey: "",
    prePr: true,
    identityKey,
    prId: "",
    role: "author",
    sourceRefName: fullSourceRef(quickfix.branchName),
    targetRefName: fullSourceRef(baseBranch),
    sourceRepository: {
      id: String(quickfix.repositoryId || ""),
      name: String(quickfix.repositoryName || ""),
      fullName: String(quickfix.repositoryName || remoteUrl),
      remoteUrl,
      sameAsTarget: true,
      canPush: null,
    },
    targetRemoteUrl: remoteUrl,
    baselineSha: quickfix.sourceBaselineSha || "",
    checkout: (workspace.review?.checkout as ReviewGitSubject["checkout"]) || null,
    auth,
    ...(remoteIdentity ? { remoteIdentity } : {}),
  };
}

export function buildReviewSubject(this: BaseProviderManager, workspace: ReviewWorkspaceRef): ReviewGitSubject {
  const review = workspace.review;
  if (!review) throw new Error("This workspace is not linked to a pull request.");
  if (!review.prKey && workspace.quickfix) return this.buildPrePrSubject(workspace);
  const { cwd, auth, remoteIdentity } = this.reviewSubjectBasics(workspace, review.connectionId || "");
  const summary = (
    review.prKey ? this.findSummary(review.prKey) || this.snapshot.pullRequests[review.prKey] : null
  ) as {
    sourceRepository?: ReviewSourceRepository | null;
  } | null;
  // The live provider snapshot knows better than the persisted copy whether the PR is still open.
  const prInfo = ((summary as { pullRequest?: Record<string, unknown> } | null)?.pullRequest ||
    review.pullRequest ||
    {}) as {
    status?: string;
    state?: string;
    mergedAt?: string | null;
    closedAt?: string | null;
    targetRefName?: string | null;
  };
  const prStatus = String(prInfo.status || prInfo.state || "").toLowerCase();
  const pullRequestClosed = prInfo.mergedAt
    ? "merged"
    : ["abandoned", "completed", "closed", "merged"].includes(prStatus)
      ? prStatus
      : prInfo.closedAt
        ? "closed"
        : "";
  const persistedKey = reviewSourceIdentityKey(review as Partial<ReviewInfo>);
  const liveKey = summary
    ? reviewSourceIdentityKey({
        provider: review.provider,
        connectionId: review.connectionId,
        prKey: review.prKey,
        pullRequest: (summary as { pullRequest?: ReviewInfo["pullRequest"] }).pullRequest ?? null,
        sourceRepository: summary.sourceRepository,
      })
    : "";
  return {
    workspaceId: workspace.id,
    profileId: workspace.profileId || "default",
    cwd,
    provider: review.provider || this.providerLabel,
    connectionId: review.connectionId || "",
    prKey: review.prKey || "",
    prId: review.pullRequest?.id ?? review.pullRequest?.number ?? "",
    role: review.role || "",
    sourceRefName: review.pullRequest?.sourceRefName || "",
    // The live target wins: a provider-side retarget must be seen by the next
    // proposal (and invalidate one still open), not wait for the PR to be reopened.
    targetRefName: prInfo.targetRefName || review.pullRequest?.targetRefName || "",
    sourceRepository: review.sourceRepository || summary?.sourceRepository || null,
    targetRemoteUrl: review.repository?.remoteUrl || "",
    baselineSha: review.sourceBaselineSha || "",
    ...(pullRequestClosed ? { pullRequestClosed } : {}),
    ...(persistedKey && liveKey && persistedKey !== liveKey
      ? {
          identityConflict: `${review.sourceRepository?.fullName || "recorded source"} → ${(summary as { sourceRepository?: ReviewSourceRepository | null }).sourceRepository?.fullName || "current source"}`,
        }
      : {}),
    checkout: (review.checkout as ReviewGitSubject["checkout"]) || null,
    auth,
    ...(remoteIdentity ? { remoteIdentity } : {}),
  };
}

/**
 * Initialize a missing baseline for a workspace that is about to be saved
 * (a new managed checkout, or "Work here" onto an existing one) — only when
 * Git and the provider prove the live source tip is incorporated. A failure
 * to prove leaves the baseline unknown; it never blocks opening the review.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function withProvenBaseline(this: BaseProviderManager, workspace: any): Promise<any> {
  const review = workspace?.review;
  if (!review || review.sourceBaselineSha) return workspace;
  try {
    const sha = await this.getReviewGitEngine().proveBaseline(this.buildReviewSubject(workspace));
    if (sha) return { ...workspace, review: { ...review, sourceBaselineSha: sha } };
  } catch (error) {
    this.log.warn("source baseline could not be proven; leaving it unknown", {
      workspaceId: workspace.id,
      err: (error as Error)?.message || String(error),
    });
  }
  return workspace;
}

export function reviewRequester(this: BaseProviderManager, requester?: ReviewGitRequester): ReviewGitRequester {
  return requester || { source: "ui" };
}

/** Shared body of AzureDevOpsManager.fetchReviewWorkspace / GitHubManager.fetchReviewWorkspace. */
export async function fetchReviewWorkspace(
  this: BaseProviderManager,
  {
    workspace,
    requester,
  }: {
    workspace: ReviewWorkspaceRef;
    requester?: ReviewGitRequester;
  },
): Promise<ReviewGitResult> {
  this.log.info("fetch review workspace", { workspaceId: workspace.id });
  return this.getReviewGitEngine().fetch(this.buildReviewSubject(workspace), this.reviewRequester(requester));
}

/** Rebase onto the PR TARGET branch. Asks for confirmation first; never touches the source baseline. */
export async function rebaseReviewWorkspace(
  this: BaseProviderManager,
  {
    workspace,
    requester,
    confirmation,
    askFirst,
  }: {
    workspace: ReviewWorkspaceRef;
    requester?: ReviewGitRequester;
    confirmation?: ReviewGitConfirmation;
    askFirst?: boolean;
  },
): Promise<ReviewGitResult> {
  this.log.info("rebase review workspace", { workspaceId: workspace.id });
  return this.getReviewGitEngine().rebase(
    this.buildReviewSubject(workspace),
    this.reviewRequester(requester),
    confirmation,
    { askFirst },
  );
}

/**
 * Push HEAD to the PR SOURCE ref in the verified source repository — never
 * to `origin` by assumption, never to the local branch alias. Regular push
 * needs a fast-forward; force push is explicit and leases the exact live SHA.
 */
export async function pushReviewWorkspace(
  this: BaseProviderManager,
  {
    workspace,
    force = false,
    requester,
    confirmation,
    requireProposal = false,
  }: {
    workspace: ReviewWorkspaceRef;
    force?: boolean;
    requester?: ReviewGitRequester;
    confirmation?: ReviewGitConfirmation;
    /** Describe the push first and only run it when the continuation names that proposal. */
    requireProposal?: boolean;
  },
): Promise<ReviewGitResult> {
  this.log.info("push review workspace", { workspaceId: workspace.id, force });
  return this.getReviewGitEngine().push(this.buildReviewSubject(workspace), this.reviewRequester(requester), {
    force,
    confirmation,
    requireProposal,
  });
}

/**
 * Bring a review checkout up to the PR's latest source commit — the Refresh
 * button's git-mutating half. The exact live source SHA is pinned, then:
 * equal → nothing; fast-forwardable → fast-forward; HEAD exactly equal to the
 * persisted baseline (nothing local on top of the last integrated source
 * state) → reset after a recovery ref; anything else that would discard
 * commits → a confirmation proposal. Dirty trees and active operations block.
 * The same flow serves the UI and the MCP broker; role never decides it.
 */
export async function syncReviewWorkspace(
  this: BaseProviderManager,
  {
    workspace,
    requester,
    confirmation,
  }: {
    workspace: ReviewWorkspaceRef;
    requester?: ReviewGitRequester;
    confirmation?: ReviewGitConfirmation;
  },
): Promise<ReviewWorkspaceSyncResult> {
  this.log.info("sync review workspace", { workspaceId: workspace.id });
  return this.getReviewGitEngine().refresh(
    this.buildReviewSubject(workspace),
    this.reviewRequester(requester),
    confirmation,
  );
}
