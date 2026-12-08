import type { RemoteIdentityOptions } from "../../shared/review-source-identity.js";
import type { ReviewCheckout, ReviewSourceRepository } from "../../shared/types/state.js";
import type { CommitSummary } from "./inspect.js";

/**
 * Everything the engine needs to know about one checkout: a PR-linked one, or a
 * quickfix branch that has no pull request yet (`prePr`, empty `prKey`, source
 * and target repository the same one).
 */
export interface ReviewGitSubject {
  workspaceId: string;
  profileId: string;
  cwd: string;
  provider: string;
  connectionId: string;
  prKey: string;
  /** True for a quickfix branch without a pull request: the only expected local branch is `sourceRefName`. */
  prePr?: boolean;
  /** The pre-PR identity the baseline is bound to (`prePrSourceIdentityKey`); only set when `prePr`. */
  identityKey?: string;
  prId: string | number;
  role: string;
  sourceRefName: string;
  targetRefName: string;
  sourceRepository: ReviewSourceRepository | null;
  /** The TARGET repository's clone URL (`review.repository.remoteUrl`). */
  targetRemoteUrl: string;
  baselineSha: string;
  /** Set when the provider's current PR source differs from the persisted link; blocks source-targeted work. */
  identityConflict?: string;
  /** Set to the provider's word for it ("completed", "abandoned", "closed", "merged") once the pull request is no longer open. */
  pullRequestClosed?: string;
  checkout: ReviewCheckout | null;
  auth: { login?: string; token: string; authUrl: string | readonly string[] };
  /**
   * How remotes of this PR's provider compare (`sameRemote`'s options): a GitLab connection supplies its
   * host and SSH host so an HTTPS and an SSH spelling of one project, or a relative-URL prefix, still match.
   * Absent for providers whose spellings fold without it.
   */
  remoteIdentity?: RemoteIdentityOptions;
}

export interface ReviewGitRequester {
  source: "ui" | "mcp";
  agent?: string;
  panelId?: string;
  /** What the agent reported the user answered. Audit context only, never proof. */
  consent?: string;
  operationId?: string;
}

export type ReviewGitBlockCode =
  | "no-checkout"
  | "branch-mismatch"
  | "detached-head"
  | "dirty-tree"
  | "operation-in-progress"
  | "source-ref-deleted"
  | "branch-not-published"
  | "source-unverified"
  | "source-identity-changed"
  | "pull-request-closed"
  | "source-repo-unsupported"
  | "source-not-writable"
  | "shallow-history"
  | "behind-remote"
  | "not-fast-forward"
  | "nothing-to-commit"
  | "conflicts-unresolved"
  | "no-operation"
  | "invalid-paths"
  | "audit-unavailable"
  | "recovery-ref-failed"
  | "stale";

export type ReviewGitProposalKind =
  "reset" | "rebase" | "push" | "force-push" | "stage" | "unstage" | "commit" | "continue" | "skip" | "abort";

export interface ReviewGitProposal {
  proposalId: string;
  kind: ReviewGitProposalKind;
  title: string;
  message: string;
  /** The repository facts this proposal pins; a continuation is refused if any of them changed. */
  facts: Record<string, string | number | boolean | string[] | null>;
  /** Local commits the action would discard or rewrite. */
  affectedCommits: CommitSummary[];
  affectedTotal: number;
  /** Remote or target commits the action would bring in or replace. */
  incomingCommits: CommitSummary[];
  incomingTotal: number;
  choices: Array<{ id: "proceed" | "keep" | "cancel"; label: string }>;
}

export interface ReviewGitConfirmation {
  proposalId: string;
  /** The facts the caller was shown; only used to name what changed when the proposal went stale. */
  facts?: ReviewGitProposal["facts"];
}

export interface ReviewGitBase {
  message: string;
  headSha: string;
  previousHeadSha: string;
  /** Set when a successful integration or push could not be recorded as the new baseline. */
  baselineWarning?: string;
  operationId?: string;
}

export type ReviewGitSuccessStatus =
  | "already-current"
  | "updated"
  | "reset"
  | "ahead"
  | "rebased"
  | "pushed"
  | "up-to-date"
  | "fetched"
  | "staged"
  | "unstaged"
  | "committed"
  | "continued"
  | "skipped"
  | "aborted";

type ReviewGitSuccess<S extends ReviewGitSuccessStatus> = ReviewGitBase & {
  status: S;
  commitCount?: number;
  discardedCount?: number;
  liveSha?: string;
  recoveryRef?: string;
  conflictedPaths?: string[];
};

export type ReviewGitResult =
  | (ReviewGitBase & { status: "blocked"; code: ReviewGitBlockCode; guidance?: string })
  | (ReviewGitBase & {
      status: "confirm-required";
      proposal: ReviewGitProposal;
      stale?: boolean;
      /** Which pinned facts differ from the ones the caller was shown (when it said which). */
      changedFacts?: string[];
    })
  | { [S in ReviewGitSuccessStatus]: ReviewGitSuccess<S> }[ReviewGitSuccessStatus]
  | (ReviewGitBase & { status: "conflict"; conflictedPaths: string[]; operation: string });

export type ReviewGitStatus = ReviewGitResult["status"];
