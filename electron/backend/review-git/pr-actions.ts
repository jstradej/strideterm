import { createHash, randomUUID } from "node:crypto";
import { gitHubWorkItemOrigin } from "../../shared/github-work-item.js";
import type { WorkspaceState } from "../../shared/types/state.js";
import {
  reviewPrActionOptionsSchema,
  reviewPrActionOutcomeSchema,
  reviewPrActionSnapshotSchema,
  isReviewPrReviewerAction,
  selectReviewPrMergeMethod,
  withoutReviewPrMergeMethods,
  withoutReviewPrTeamReviewers,
  type ReviewPrAction,
  type ReviewPrActionOptions,
  type ReviewPrActionOutcome,
  type ReviewPrActionProposal,
  type ReviewPrActionSnapshot,
  type ReviewPrProvider,
  REVIEW_PR_ACTION_OPERATION_KIND,
  REVIEW_PR_ACTION_PROPOSAL_OPERATION_KIND,
  REVIEW_PR_INSPECT_OPERATION_KIND,
} from "../../shared/review-pr-actions.js";
import type { OperationHandle, OperationRecord, OperationRegistry } from "../operation-registry.js";
import { assertNever, requireReviewProvider, type ReviewProviderId } from "../../shared/review-providers.js";
import { reviewPrActionSnapshotFingerprint } from "../shared/review-pr-action-fingerprint.js";
import { parseGitLabPrKey } from "../gitlab-utils.js";

function matchesActionOutcomeSnapshot(outcome: ReviewPrActionOutcome, pinned: ReviewPrActionSnapshot): boolean {
  const snapshot = outcome.snapshot;
  const pinnedOrigin = gitHubWorkItemOrigin(pinned.url);
  return (
    !snapshot ||
    (snapshot.provider === pinned.provider &&
      snapshot.prKey === pinned.prKey &&
      snapshot.connectionId === pinned.connectionId &&
      (pinned.provider !== "github" ||
        (String(snapshot.number) === String(pinned.number) &&
          snapshot.repository.toLowerCase() === pinned.repository.toLowerCase() &&
          (!pinnedOrigin || gitHubWorkItemOrigin(snapshot.url) === pinnedOrigin))) &&
      (!pinned.githubNodeId || snapshot.githubNodeId === pinned.githubNodeId) &&
      (pinned.githubRestId === undefined || snapshot.githubRestId === pinned.githubRestId) &&
      (pinned.source.repositoryId === undefined || snapshot.source.repositoryId === pinned.source.repositoryId) &&
      (pinned.target.repositoryId === undefined || snapshot.target.repositoryId === pinned.target.repositoryId))
  );
}

export function recoverReviewPrActionResult(record: OperationRecord) {
  if (record.kind !== REVIEW_PR_ACTION_OPERATION_KIND) return null;
  const { data } = reviewPrActionOutcomeSchema.safeParse(record.artifacts?.providerOutcome);
  if (
    !data ||
    data.provider !== record.intent?.provider ||
    data.prKey !== record.intent?.prKey ||
    data.action !== record.intent?.action
  )
    return null;
  const { data: pinned } = reviewPrActionSnapshotSchema.safeParse(record.intent.pinned);
  if (
    !pinned ||
    pinned.provider !== data.provider ||
    pinned.prKey !== data.prKey ||
    !matchesActionOutcomeSnapshot(data, pinned)
  )
    return null;
  return { status: "succeeded" as const, result: { ...data } };
}

const PROPOSAL_TTL_MS = 10 * 60 * 1000;
const PROPOSAL_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_PROPOSALS = 200;
type ActionManager = {
  getConnectionScopeRevision?: (connectionId: string) => number;
  getPullRequestActionSnapshot: (prKey: string, options: { fresh: true }) => Promise<unknown>;
  validatePullRequestReviewer?: (
    snapshot: ReviewPrActionSnapshot,
    login: string,
    repeat: boolean,
  ) => Promise<{ login: string; id: number }>;
  executePullRequestAction: (input: {
    prKey: string;
    action: ReviewPrAction;
    options: ReviewPrActionOptions;
    expectedSnapshot: ReviewPrActionSnapshot;
  }) => Promise<unknown>;
};
type AuditStore = {
  insertEntry?: (entry: Record<string, unknown>) => number | null;
  finishEntry?: (
    id: number,
    outcome: {
      success: boolean;
      errorMessage?: string | null;
      durationMs?: number | null;
      details?: Record<string, unknown>;
    },
  ) => boolean;
};
type Located = {
  workspace: WorkspaceState;
  provider: ReviewPrProvider;
  manager: ActionManager;
  profileId: string;
};

export type ReviewPrActionRequester = { source: "mcp"; agent: string; panelId: string } | { source: "ui" };

export interface ReviewPrActionProposalInput {
  action: ReviewPrAction;
  options: ReviewPrActionOptions;
  idempotencyKey: string;
}

export interface ReviewPrActionProposalCaller {
  profileId: string;
  workspaceId: string;
  requester: ReviewPrActionRequester;
}

interface StoredProposal {
  proposal: ReviewPrActionProposal;
  requester: ReviewPrActionRequester;
  status: "pending" | "confirming" | "rejected" | "expired" | "stale" | "started" | "succeeded" | "failed";
  operationId?: string;
  updatedAt: number;
  expectedHash: string;
  identityKey: string;
  factsKey: string;
  confirmedAt?: string;
  confirmedBy?: string;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function hash(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

/** GitHub repository names are case-insensitive and arrive in either case; the other providers' paths are used as given. */
function identityRepository(snapshot: ReviewPrActionSnapshot): string {
  switch (snapshot.provider) {
    case "github":
    case "gitea":
      return snapshot.repository.toLowerCase();
    case "azure-devops":
    case "gitlab":
      return snapshot.repository;
    default:
      return assertNever(snapshot.provider);
  }
}

function prIdentities(snapshot: ReviewPrActionSnapshot): string[] {
  const repository = identityRepository(snapshot);
  const number = String(snapshot.number);
  const keys = [JSON.stringify([snapshot.provider, "connection", snapshot.connectionId, repository, number])];
  if (snapshot.provider === "github" && snapshot.url) {
    const origin = gitHubWorkItemOrigin(snapshot.url);
    if (origin) {
      keys.push(JSON.stringify(["github", "repository", origin, repository, number]));
      if (snapshot.githubNodeId) keys.push(JSON.stringify(["github", "node", origin, snapshot.githubNodeId]));
      if (snapshot.githubRestId) keys.push(JSON.stringify(["github", "rest", origin, snapshot.githubRestId]));
    }
  }
  return keys;
}

function actionLabel(action: ReviewPrAction): string {
  const labels: Record<ReviewPrAction, string> = {
    approve: "Approve pull request",
    request_review: "Request GitHub review",
    rerequest_review: "Request another GitHub review",
    complete: "Complete pull request",
    enable_auto_complete: "Enable auto-complete",
    disable_auto_complete: "Disable auto-complete",
    merge: "Merge pull request",
    enqueue_merge: "Add to GitHub merge queue",
    enable_auto_merge: "Enable auto-merge",
    disable_auto_merge: "Disable auto-merge",
    set_draft: "Mark pull request as draft",
    set_ready: "Mark pull request as ready",
    abandon: "Abandon pull request",
    reactivate: "Reactivate pull request",
    close: "Close pull request",
    reopen: "Reopen pull request",
  };
  return labels[action];
}

/** How each provider's approve action reads in the proposal text; GitLab approves the MR head SHA. */
const APPROVE_TEXT: Record<ReviewProviderId, string> = {
  "azure-devops":
    "Submit an approval vote for this pull request after checking its current source commit; Azure DevOps applies the vote at PR level.",
  github: "Submit an approval for this exact source commit.",
  gitlab: "Submit an approval for this exact source commit (the merge request head SHA).",
  gitea: "Submit an approval for this exact source commit.",
};

function actionMessage(
  action: ReviewPrAction,
  snapshot: ReviewPrActionSnapshot,
  options: ReviewPrActionOptions,
): string {
  const actionText: Record<ReviewPrAction, string> = {
    approve: APPROVE_TEXT[snapshot.provider],
    request_review: `Request a GitHub review from @${options.reviewerLogin}.`,
    rerequest_review: `Request another GitHub review from @${options.reviewerLogin}.`,
    complete: `Complete this pull request using ${options.mergeMethod || "merge"} strategy if provider policies allow it. No policy bypass or source branch deletion will be requested.`,
    enable_auto_complete: `Queue provider auto-complete using ${options.mergeMethod || "merge"} strategy. This accepts scheduling; the provider may complete it later when its policies pass.`,
    disable_auto_complete: "Cancel provider auto-complete.",
    merge: `Merge this pull request using ${options.mergeMethod || "merge"} strategy. Provider policies still apply; no bypass or source branch deletion will be requested.`,
    enable_auto_merge: `Enable provider auto-merge using ${options.mergeMethod || "merge"} strategy. This accepts scheduling; the provider may merge later when its policies pass.`,
    enqueue_merge: "Add this exact source commit to the GitHub merge queue. GitHub decides when it merges.",
    disable_auto_merge: "Disable provider auto-merge.",
    set_draft: "Mark this pull request as a draft.",
    set_ready: "Mark this pull request as ready for review.",
    abandon: "Abandon this pull request.",
    reactivate: "Reactivate this pull request.",
    close: "Close this pull request.",
    reopen: "Reopen this pull request.",
  };
  const checks = snapshot.checks;
  const providerInfo = requireReviewProvider(snapshot.provider);
  // The texts are written for "pull request"; the provider's own noun replaces it (a no-op where it is the same).
  const headline = actionText[action].replaceAll("pull request", providerInfo.prNoun);
  return [
    headline,
    `${providerInfo.prNounShort} ${providerInfo.prIdPrefix}${snapshot.number}: ${snapshot.title} (${snapshot.repository})`,
    `Source: ${snapshot.source.repository} ${snapshot.source.branch} @ ${snapshot.source.sha.slice(0, 12) || "unknown"}`,
    `Target: ${snapshot.target.repository} ${snapshot.target.branch} @ ${snapshot.target.sha.slice(0, 12) || "unknown"}`,
    `State: ${snapshot.state}${snapshot.isDraft ? " (draft)" : ""}; auto-merge: ${snapshot.autoMerge === null ? "unknown" : snapshot.autoMerge ? "on" : "off"}.`,
    `Checks: ${checks.state} — ${checks.successful} successful, ${checks.failed} failed, ${checks.pending} pending, ${checks.total} total.`,
    "Review this proposal in strIDEterm and confirm there before the action can start. An agent response cannot confirm it.",
  ].join("\n");
}

/** The provider-shaped repository columns of an audit row (Azure org/project, GitHub owner/repo, GitLab namespace/project). */
function auditIdentity(
  located: Located,
  snapshot: ReviewPrActionSnapshot,
): { organization: string; project: string; owner: string; repository: string } {
  const empty = { organization: "", project: "", owner: "", repository: snapshot.repository };
  switch (located.provider) {
    case "azure-devops":
      return {
        ...empty,
        organization: located.workspace.review?.orgUrl || "",
        project: located.workspace.review?.project?.name || snapshot.repository.split("/")[0] || "",
      };
    case "github":
    case "gitea":
      return {
        ...empty,
        owner: snapshot.repository.split("/")[0] || "",
        repository: snapshot.repository.split("/").slice(1).join("/"),
      };
    case "gitlab":
      // A project path has any depth: the namespace is everything before the last segment.
      return {
        ...empty,
        owner: snapshot.repository.split("/").slice(0, -1).join("/"),
        repository: snapshot.repository.split("/").at(-1) || "",
      };
    default:
      return assertNever(located.provider);
  }
}

/** The columns the GitLab audit table has instead of owner/repository: numeric project id, full path and MR iid. */
function gitlabAuditTarget(
  snapshot: ReviewPrActionSnapshot,
  prKey: string,
): { projectId: string; projectPath: string; mrIid: string } {
  return {
    projectId: String(parseGitLabPrKey(prKey)?.projectId ?? ""),
    projectPath: snapshot.repository,
    mrIid: String(snapshot.number),
  };
}

/** Extra audit columns a provider's table has; only GitLab has any. Exhaustive: a new provider must decide. */
function auditProviderColumns(
  provider: ReviewProviderId,
  snapshot: ReviewPrActionSnapshot,
  prKey: string,
): Record<string, string> {
  switch (provider) {
    case "azure-devops":
    case "github":
      return {};
    case "gitea":
      return {};
    case "gitlab":
      return gitlabAuditTarget(snapshot, prKey);
    default:
      return assertNever(provider);
  }
}

function proposalDedupeKey(
  snapshot: ReviewPrActionSnapshot,
  action: ReviewPrAction,
  options: ReviewPrActionOptions,
  profileId: string,
  workspaceId: string,
  identityKey: string,
): string {
  return hash({ identityKey, profileId, workspaceId, action, options, snapshot });
}

function proposalStatusResult(record: StoredProposal) {
  return {
    status: record.status,
    proposal: record.proposal,
    ...(record.operationId ? { operationId: record.operationId } : {}),
  };
}

export function createReviewPrActionService({
  getState,
  locate,
  operations,
  auditStores,
  refreshAzure,
  refreshGitHub,
  refreshGitLab,
  refreshGitea,
  broadcastState,
  log,
  now = Date.now,
}: {
  getState: () => { workspaces: WorkspaceState[]; profiles: Array<{ id: string }> };
  locate: (workspaceId: string, profileId: string) => Located;
  operations: OperationRegistry;
  auditStores: { azure?: AuditStore; github?: AuditStore; gitlab?: AuditStore; gitea?: AuditStore };
  refreshAzure: () => Promise<unknown>;
  refreshGitHub: () => Promise<unknown>;
  refreshGitLab?: () => Promise<unknown>;
  refreshGitea?: () => Promise<unknown>;
  broadcastState: () => void;
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
    error(message: string, meta?: Record<string, unknown>): void;
  };
  now?: () => number;
}) {
  const proposals = new Map<string, StoredProposal>();
  const pendingByFacts = new Map<string, string>();
  const prLocks = new Map<string, Promise<void>>();

  function forgetPendingFacts(record: StoredProposal): void {
    if (pendingByFacts.get(record.factsKey) === record.proposal.proposalId) pendingByFacts.delete(record.factsKey);
  }

  function prune(): void {
    const cutoff = now() - PROPOSAL_RETENTION_MS;
    for (const [proposalId, record] of proposals) {
      if (record.status === "pending" && Date.parse(record.proposal.expiresAt) <= now()) {
        record.status = "expired";
        record.updatedAt = now();
        forgetPendingFacts(record);
      }
      if (record.updatedAt < cutoff || proposals.size > MAX_PROPOSALS) {
        proposals.delete(proposalId);
        forgetPendingFacts(record);
      }
    }
  }

  function publish(): void {
    try {
      broadcastState();
    } catch {
      // Operation and proposal state remains authoritative if a renderer update is unavailable.
    }
  }

  function getLocated(workspaceId: string, profileId: string): Located {
    const located = locate(workspaceId, profileId);
    if (!located.workspace.review?.prKey) {
      throw new Error("There is no pull request yet for this quickfix branch, so there is nothing to act on.");
    }
    if (located.provider !== located.workspace.review.provider) throw new Error("The pull request provider changed.");
    return located;
  }

  async function fetchSnapshot(located: Located): Promise<ReviewPrActionSnapshot> {
    const review = located.workspace.review;
    if (!review?.prKey || typeof located.manager.getPullRequestActionSnapshot !== "function") {
      throw new Error("Pull request actions are unavailable for this provider.");
    }
    const snapshot = reviewPrActionSnapshotSchema.parse(
      await located.manager.getPullRequestActionSnapshot(review.prKey, { fresh: true }),
    );
    if (snapshot.provider !== located.provider || snapshot.prKey !== review.prKey) {
      throw new Error("The provider returned a pull request that does not match this review workspace.");
    }
    if (snapshot.connectionId !== review.connectionId) throw new Error("The pull request connection changed.");
    if (
      located.provider === "github" &&
      ((review.pullRequest?.nodeId !== undefined && snapshot.githubNodeId !== review.pullRequest.nodeId) ||
        (review.pullRequest?.restId !== undefined && snapshot.githubRestId !== review.pullRequest.restId))
    ) {
      throw new Error("The provider returned a pull request that does not match this review workspace.");
    }
    if (
      located.provider === "gitea" &&
      (String(review.pullRequest?.restId || "") !== snapshot.providerResourceId ||
        String(review.repository?.id || "") !== String(snapshot.target.repositoryId || ""))
    ) {
      throw new Error("The provider returned a pull request that does not match this review workspace.");
    }
    return snapshot;
  }

  function usesMergeMethod(action: ReviewPrAction): boolean {
    return ["complete", "enable_auto_complete", "merge", "enable_auto_merge"].includes(action);
  }

  function validateOptions(action: ReviewPrAction, options: ReviewPrActionOptions): ReviewPrActionOptions {
    if (options.mergeMethod && !usesMergeMethod(action))
      throw new Error("mergeMethod only applies to merge or auto-complete actions.");
    if (options.reviewerId || Boolean(options.reviewerLogin) !== isReviewPrReviewerAction(action)) {
      throw new Error("Provide a GitHub login only for a reviewer request.");
    }
    return options;
  }

  function startOperation(
    located: Located,
    kind: string,
    idempotencyKey: string,
    input: unknown,
    step: string,
    run: (operationId: string) => Promise<Record<string, unknown>>,
  ) {
    const inputHash = hash(input);
    return operations.accept(
      {
        kind,
        profileId: located.profileId,
        originWorkspaceId: located.workspace.id,
        idempotencyKey,
        inputHash,
        initialStep: step,
        intent: {
          provider: located.provider,
          prKey: located.workspace.review?.prKey || "",
          workspaceId: located.workspace.id,
          profileId: located.profileId,
          ...((input && typeof input === "object" ? input : {}) as Record<string, unknown>),
        },
      },
      async (handle) => {
        await handle.update({ workspaceId: located.workspace.id });
        return run(handle.record.operationId);
      },
    );
  }

  async function withPrLock<T>(keys: string[], run: () => Promise<T>): Promise<T> {
    const previous = keys.map((key) => prLocks.get(key));
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    for (const key of keys) prLocks.set(key, current);
    await Promise.all(previous);
    try {
      return await run();
    } finally {
      release();
      for (const key of keys) {
        if (prLocks.get(key) === current) prLocks.delete(key);
      }
    }
  }

  async function startInspection(
    workspaceId: string,
    profileId: string,
    idempotencyKey: string,
  ): Promise<{ started: true; operationId: string }> {
    const located = getLocated(workspaceId, profileId);
    const input = {
      provider: located.provider,
      prKey: located.workspace.review!.prKey,
      identity: reviewIdentity(located),
    };
    const accepted = await startOperation(
      located,
      REVIEW_PR_INSPECT_OPERATION_KIND,
      idempotencyKey,
      input,
      "fetching PR checks",
      async () => ({
        snapshot: await fetchSnapshot(located),
      }),
    );
    return { started: true, operationId: accepted.record.operationId };
  }

  function reviewIdentity(located: Located): string {
    const review = located.workspace.review;
    return JSON.stringify([
      located.provider,
      located.workspace.cwd,
      review?.connectionId || "",
      review?.prKey || "",
      review?.sourceRepository?.fullName || review?.sourceRepository?.remoteUrl || "",
      review?.pullRequest?.sourceRefName || "",
      ...(located.provider === "github" && review?.connectionId
        ? [
            located.manager.getConnectionScopeRevision?.(review.connectionId) ?? "",
            review.pullRequest?.nodeId ?? "",
            review.pullRequest?.restId ?? "",
          ]
        : []),
    ]);
  }

  async function inspect(workspaceId: string, profileId: string): Promise<ReviewPrActionSnapshot> {
    return fetchSnapshot(getLocated(workspaceId, profileId));
  }

  async function prepareUserProposal(
    action: ReviewPrAction,
    options: ReviewPrActionOptions,
    workspaceId: string,
    profileId: string,
    validateCaller: () => void,
  ): Promise<void> {
    const located = getLocated(workspaceId, profileId);
    await createProposal(
      located,
      reviewIdentity(located),
      action,
      validateOptions(action, options),
      { workspaceId, profileId, requester: { source: "ui" } },
      validateCaller,
    );
  }

  async function createProposal(
    located: Located,
    identity: string,
    action: ReviewPrAction,
    requestedOptions: ReviewPrActionOptions,
    caller: ReviewPrActionProposalCaller,
    validateCaller?: () => void,
  ): Promise<Record<string, unknown>> {
    const current = await fetchSnapshot(located);
    validateCaller?.();
    if (identity !== reviewIdentity(getLocated(caller.workspaceId, caller.profileId))) {
      throw new Error("The review workspace changed before the pull request action was prepared.");
    }
    if (!current.supportedActions.includes(action)) {
      const reason = current.provider === "github" && action === "merge" ? current.mergeReadiness.reason : undefined;
      throw new Error(reason || `${action} is not supported for this pull request.`);
    }
    if (["merge", "complete"].includes(action) && current.mergeReadiness.state !== "ready") {
      throw new Error(
        `Direct merge is unavailable while provider merge readiness is ${current.mergeReadiness.state}${current.mergeReadiness.reason ? `: ${current.mergeReadiness.reason}` : "."}`,
      );
    }
    const options: ReviewPrActionOptions = {};
    if (usesMergeMethod(action)) {
      const method = selectReviewPrMergeMethod(current.mergeMethods, requestedOptions.mergeMethod);
      if (!method) throw new Error("The requested merge method is unavailable for this pull request.");
      options.mergeMethod = method;
    }
    if (requestedOptions.reviewerLogin) {
      if (!located.manager.validatePullRequestReviewer) throw new Error("GitHub reviewer lookup is unavailable.");
      const reviewer = await located.manager.validatePullRequestReviewer(
        current,
        requestedOptions.reviewerLogin,
        action === "rerequest_review",
      );
      validateCaller?.();
      if (identity !== reviewIdentity(getLocated(caller.workspaceId, caller.profileId))) {
        throw new Error("The review workspace changed before the pull request action was prepared.");
      }
      options.reviewerLogin = reviewer.login;
      options.reviewerId = reviewer.id;
    }
    const factsKey = proposalDedupeKey(current, action, options, caller.profileId, caller.workspaceId, identity);
    const duplicateId = pendingByFacts.get(factsKey);
    const duplicate = duplicateId ? proposals.get(duplicateId) : undefined;
    if (duplicate?.status === "pending" && Date.parse(duplicate.proposal.expiresAt) > now()) {
      return { proposalId: duplicate.proposal.proposalId, status: "pending", deduplicated: true };
    }
    const proposalId = randomUUID();
    const proposal: ReviewPrActionProposal = {
      proposalId,
      profileId: caller.profileId,
      workspaceId: caller.workspaceId,
      provider: current.provider,
      prKey: current.prKey,
      action,
      options,
      title: actionLabel(action),
      message: actionMessage(action, current, options),
      snapshot: current,
      expiresAt: new Date(now() + PROPOSAL_TTL_MS).toISOString(),
    };
    proposals.set(proposalId, {
      proposal,
      requester: { ...caller.requester },
      status: "pending",
      updatedAt: now(),
      expectedHash: reviewPrActionSnapshotFingerprint(current),
      identityKey: identity,
      factsKey,
    });
    pendingByFacts.set(factsKey, proposalId);
    publish();
    return { proposalId, status: "pending", proposal };
  }

  async function startProposal(
    input: ReviewPrActionProposalInput,
    caller: ReviewPrActionProposalCaller,
  ): Promise<{ started: true; operationId: string }> {
    const options = validateOptions(input.action, reviewPrActionOptionsSchema.parse(input.options));
    const located = getLocated(caller.workspaceId, caller.profileId);
    const identity = reviewIdentity(located);
    const accepted = await startOperation(
      located,
      REVIEW_PR_ACTION_PROPOSAL_OPERATION_KIND,
      `review-pr-proposal:${input.idempotencyKey}`,
      { action: input.action, options, identity },
      "fetching current pull request state",
      () => createProposal(located, identity, input.action, options, caller),
    );
    return { started: true, operationId: accepted.record.operationId };
  }

  function beginAudit(
    located: Located,
    stored: StoredProposal,
    operationId: string,
  ): { store: AuditStore; id: number; startedAt: number } {
    const store = {
      "azure-devops": auditStores.azure,
      github: auditStores.github,
      gitlab: auditStores.gitlab,
      gitea: auditStores.gitea,
    }[located.provider];
    if (!store?.insertEntry || !store.finishEntry) throw new Error("The pull request action audit is unavailable.");
    const snapshot = stored.proposal.snapshot;
    const id = store.insertEntry({
      timestamp: new Date(now()).toISOString(),
      connectionId: snapshot.connectionId,
      ...auditIdentity(located, snapshot),
      ...auditProviderColumns(located.provider, snapshot, stored.proposal.prKey),
      operation: `reviewPr${stored.proposal.action}`,
      category: "write",
      method: stored.requester.source === "ui" ? "UI" : "MCP",
      url: snapshot.url || "",
      statusCode: null,
      success: false,
      errorMessage: "started; outcome not yet recorded",
      durationMs: null,
      resourceType: "pullRequest",
      resourceId: String(snapshot.number),
      summary: `${stored.proposal.action} pull request ${snapshot.number}`,
      userInitiated: stored.requester.source === "ui",
      operationId,
      details: JSON.stringify({
        workspaceId: stored.proposal.workspaceId,
        profileId: stored.proposal.profileId,
        provider: stored.proposal.provider,
        prKey: stored.proposal.prKey,
        action: stored.proposal.action,
        options: stored.proposal.options,
        requester: stored.requester,
        confirmedBy: {
          source: "application",
          viewerId: stored.confirmedBy || "",
          confirmedAt: stored.confirmedAt || "",
        },
        pinned: stored.proposal.snapshot,
      }),
    });
    if (id === null || id === undefined)
      throw new Error("The pull request action could not be audited; it was not run.");
    return { store, id, startedAt: now() };
  }

  function finishAudit(
    audit: { store: AuditStore; id: number; startedAt: number },
    success: boolean,
    result: string,
    errorMessage?: string,
  ): boolean {
    try {
      return (
        audit.store.finishEntry?.(audit.id, {
          success,
          errorMessage: errorMessage || null,
          durationMs: now() - audit.startedAt,
          details: { outcome: result },
        }) === true
      );
    } catch {
      return false;
    }
  }

  async function runAction(
    proposalId: string,
    handle: OperationHandle,
    includeReviewReceipt?: true,
    reviewReceiptRequestId?: string,
  ): Promise<Record<string, unknown>> {
    const { operationId } = handle.record;
    const stored = proposals.get(proposalId);
    if (!stored || stored.status !== "confirming")
      throw new Error("The pull request action proposal is no longer approved.");
    const { proposal } = stored;
    const lockKeys = prIdentities(proposal.snapshot);
    return withPrLock(lockKeys, async () => {
      const located = getLocated(proposal.workspaceId, proposal.profileId);
      const fresh =
        reviewIdentity(located) === stored.identityKey
          ? await fetchSnapshot(located).catch((error: unknown) => {
              if (reviewIdentity(getLocated(proposal.workspaceId, proposal.profileId)) === stored.identityKey) {
                throw error;
              }
              return undefined;
            })
          : undefined;
      if (!fresh || reviewIdentity(getLocated(proposal.workspaceId, proposal.profileId)) !== stored.identityKey) {
        stored.status = "stale";
        stored.updatedAt = now();
        forgetPendingFacts(stored);
        publish();
        return {
          provider: proposal.provider,
          prKey: proposal.prKey,
          action: proposal.action,
          status: "stale",
          message: "The review workspace changed its pull request identity after confirmation. Nothing was applied.",
        };
      }
      if (reviewPrActionSnapshotFingerprint(fresh) !== stored.expectedHash) {
        stored.status = "stale";
        stored.updatedAt = now();
        forgetPendingFacts(stored);
        publish();
        return {
          provider: proposal.provider,
          prKey: proposal.prKey,
          action: proposal.action,
          status: "stale",
          message:
            "The pull request changed after confirmation. Nothing was applied; inspect the current pull request and request a new proposal.",
          snapshot: fresh,
        };
      }
      if (!fresh.supportedActions.includes(proposal.action)) {
        stored.status = "stale";
        stored.updatedAt = now();
        forgetPendingFacts(stored);
        publish();
        return {
          provider: proposal.provider,
          prKey: proposal.prKey,
          action: proposal.action,
          status: "stale",
          message: "The pull request no longer supports this action. Nothing was applied.",
          snapshot: fresh,
        };
      }

      const currentLocated = getLocated(proposal.workspaceId, proposal.profileId);
      if (reviewIdentity(currentLocated) !== stored.identityKey) {
        stored.status = "stale";
        stored.updatedAt = now();
        forgetPendingFacts(stored);
        publish();
        return {
          provider: proposal.provider,
          prKey: proposal.prKey,
          action: proposal.action,
          status: "stale",
          message:
            "The review workspace changed its pull request identity before the provider action. Nothing was applied.",
        };
      }
      const audit = beginAudit(currentLocated, stored, operationId);
      let result: ReviewPrActionOutcome;
      try {
        const rawResult = await currentLocated.manager.executePullRequestAction({
          prKey: proposal.prKey,
          action: proposal.action,
          options: proposal.options,
          expectedSnapshot: proposal.snapshot,
        });
        const parsedResult = reviewPrActionOutcomeSchema.safeParse(rawResult);
        const outcome = parsedResult.data;
        result =
          outcome &&
          outcome.provider === proposal.provider &&
          outcome.prKey === proposal.prKey &&
          outcome.action === proposal.action &&
          matchesActionOutcomeSnapshot(outcome, proposal.snapshot)
            ? outcome
            : {
                provider: proposal.provider,
                prKey: proposal.prKey,
                action: proposal.action,
                status: "accepted",
                message:
                  "The provider action request was sent, but its response could not be verified. Inspect the pull request before retrying.",
                warning: "Provider returned an invalid action result.",
              };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.startsWith("Pull request changed since the action was proposed.")) {
          finishAudit(audit, false, "stale", message);
          stored.status = "stale";
          stored.updatedAt = now();
          forgetPendingFacts(stored);
          publish();
          return {
            provider: proposal.provider,
            prKey: proposal.prKey,
            action: proposal.action,
            status: "stale",
            message: `${message} No action was applied.`,
          };
        }
        finishAudit(audit, false, "failed", message);
        log.error("review PR action failed", {
          operationId,
          proposalId,
          provider: proposal.provider,
          action: proposal.action,
          err: message,
        });
        throw new Error(
          `Provider action failed; its remote outcome may be uncertain. Inspect the pull request before retrying. ${message}`,
          { cause: error },
        );
      }

      const providerRejected = result.status === "failed";
      const unconfirmed = proposal.provider === "github" && result.status === "accepted";
      const description = providerRejected
        ? "The provider rejected the action"
        : unconfirmed
          ? "The provider did not confirm the action"
          : "The action was accepted";
      const auditRecorded = finishAudit(
        audit,
        !providerRejected && !unconfirmed,
        result.status,
        providerRejected || unconfirmed ? result.message : undefined,
      );
      let warning = result.warning;
      if (!auditRecorded) log.warn("review PR action audit outcome could not be recorded", { operationId, proposalId });
      if (!auditRecorded) {
        warning = [warning, `${description}, but its audit outcome could not be recorded.`].filter(Boolean).join(" ");
      }
      const { githubReviewReceipt, ...publicResult } = result;
      const outcome: ReviewPrActionOutcome = {
        ...publicResult,
        ...(includeReviewReceipt &&
          githubReviewReceipt && {
            githubReviewReceipt: {
              ...githubReviewReceipt,
              ...(reviewReceiptRequestId && { requestId: reviewReceiptRequestId }),
            },
          }),
        ...(warning ? { warning } : {}),
      };
      try {
        await handle.update({ artifacts: { providerOutcome: outcome } });
      } catch (error) {
        log.warn("PR action outcome could not be saved before refresh", { operationId, err: String(error) });
      }
      try {
        const refresh = {
          "azure-devops": refreshAzure,
          github: refreshGitHub,
          gitlab: refreshGitLab,
          gitea: refreshGitea,
        }[proposal.provider];
        if (!refresh) throw new Error(`${requireReviewProvider(proposal.provider).label} refresh is not available.`);
        await refresh();
      } catch (error) {
        warning = [
          warning,
          `${description}, but provider state refresh failed: ${error instanceof Error ? error.message : String(error)}`,
        ]
          .filter(Boolean)
          .join(" ");
      }
      stored.status = providerRejected ? "failed" : "succeeded";
      stored.updatedAt = now();
      forgetPendingFacts(stored);
      publish();
      return { ...outcome, ...(warning ? { warning } : {}) };
    }).catch((error: unknown) => {
      stored.status = "failed";
      stored.updatedAt = now();
      forgetPendingFacts(stored);
      publish();
      throw error;
    });
  }

  async function confirm(
    input: { proposalId: string; approved: boolean; includeReviewReceipt?: true; reviewReceiptRequestId?: string },
    profileId: string,
    viewerId: string,
  ): Promise<{ status: "started" | "starting" | "rejected" | "expired"; operationId?: string }> {
    prune();
    const stored = proposals.get(input.proposalId);
    if (!stored) throw new Error("The pull request action proposal is unavailable or expired.");
    if (stored.proposal.profileId !== profileId) throw new Error("Cross-profile refused.");
    if (stored.status === "pending" && Date.parse(stored.proposal.expiresAt) <= now()) {
      stored.status = "expired";
      stored.updatedAt = now();
      publish();
      return { status: "expired" };
    }
    if (stored.status !== "pending") {
      if (stored.status === "started" || stored.status === "succeeded") {
        return { status: "started", ...(stored.operationId ? { operationId: stored.operationId } : {}) };
      }
      return {
        status: stored.status === "confirming" ? "starting" : stored.status === "expired" ? "expired" : "rejected",
      };
    }
    if (!input.approved) {
      stored.status = "rejected";
      stored.updatedAt = now();
      forgetPendingFacts(stored);
      publish();
      return { status: "rejected" };
    }

    const proposal = stored.proposal;
    const located = getLocated(proposal.workspaceId, profileId);
    if (reviewIdentity(located) !== stored.identityKey) {
      stored.status = "stale";
      stored.updatedAt = now();
      forgetPendingFacts(stored);
      publish();
      return { status: "expired" };
    }
    stored.status = "confirming";
    stored.confirmedAt = new Date(now()).toISOString();
    stored.confirmedBy = viewerId;
    stored.updatedAt = now();
    publish();
    try {
      const accepted = await operations.accept(
        {
          kind: REVIEW_PR_ACTION_OPERATION_KIND,
          profileId,
          originWorkspaceId: proposal.workspaceId,
          idempotencyKey: `review-pr-action:${proposal.proposalId}`,
          inputHash: stored.expectedHash,
          initialStep: "rechecking pull request state",
          intent: {
            provider: proposal.provider,
            prKey: proposal.prKey,
            action: proposal.action,
            options: proposal.options,
            proposalId: proposal.proposalId,
            workspaceId: proposal.workspaceId,
            profileId,
            confirmedBy: { source: "application", viewerId, confirmedAt: stored.confirmedAt },
            pinned: proposal.snapshot,
          },
        },
        async (handle) =>
          runAction(proposal.proposalId, handle, input.includeReviewReceipt, input.reviewReceiptRequestId),
      );
      stored.operationId = accepted.record.operationId;
      if (stored.status === "confirming") stored.status = "started";
      stored.updatedAt = now();
      publish();
      return { status: "started", operationId: accepted.record.operationId };
    } catch (error) {
      stored.status = "pending";
      stored.confirmedAt = undefined;
      stored.confirmedBy = undefined;
      stored.updatedAt = now();
      publish();
      throw error;
    }
  }

  function lookupStatus(id: string, profileId: string, workspaceId: string) {
    prune();
    const stored = proposals.get(id);
    if (stored) {
      if (stored.proposal.profileId !== profileId || stored.proposal.workspaceId !== workspaceId) {
        return { status: "unavailable", reason: "unknown" };
      }
      const operation = stored.operationId ? operations.get(stored.operationId, profileId) : null;
      return {
        ...proposalStatusResult(stored),
        ...(operation
          ? {
              operation: {
                operationId: operation.operationId,
                kind: operation.kind,
                status: operation.status,
                step: operation.step,
                result: operation.result,
                error: operation.error,
              },
            }
          : {}),
      };
    }
    const byId = operations.get(id, profileId);
    const workspaceOperations = byId
      ? []
      : operations.list(profileId).filter((record) => record.originWorkspaceId === workspaceId);
    const operation =
      byId ??
      workspaceOperations.find(
        (record) => record.kind === REVIEW_PR_ACTION_OPERATION_KIND && record.intent?.proposalId === id,
      );
    if (!operation) {
      const persistedProposal = workspaceOperations.find(
        (record) => record.kind === REVIEW_PR_ACTION_PROPOSAL_OPERATION_KIND && record.result?.proposalId === id,
      );
      return persistedProposal
        ? { status: "expired", reason: "runtime_restarted", operationId: persistedProposal.operationId }
        : { status: "unavailable", reason: "unknown" };
    }
    if (operation.originWorkspaceId !== workspaceId) return { status: "unavailable", reason: "unknown" };
    if (
      operation.kind === REVIEW_PR_ACTION_PROPOSAL_OPERATION_KIND &&
      operation.result?.proposalId &&
      !proposals.has(String(operation.result.proposalId))
    ) {
      return { status: "expired", reason: "runtime_restarted", operationId: operation.operationId };
    }
    return {
      status: operation.status,
      operationId: operation.operationId,
      kind: operation.kind,
      step: operation.step,
      result: operation.result,
      error: operation.error,
    };
  }

  function proposalForConfirmation(id: string): { profileId: string; workspaceId: string } | null {
    prune();
    const stored = proposals.get(id);
    if (!stored || stored.status !== "pending") return null;
    return { profileId: stored.proposal.profileId, workspaceId: stored.proposal.workspaceId };
  }

  function lookupProposalAccess(
    id: string,
    profileId: string,
  ): { operationId?: string; status: StoredProposal["status"] } | null {
    const stored = proposals.get(id);
    if (!stored) {
      const records = operations.list(profileId);
      const execution = records.find(
        (record) => record.kind === REVIEW_PR_ACTION_OPERATION_KIND && record.intent?.proposalId === id,
      );
      if (execution) return { status: "started", operationId: execution.operationId };
      const persistedProposal = records.find(
        (record) => record.kind === REVIEW_PR_ACTION_PROPOSAL_OPERATION_KIND && record.result?.proposalId === id,
      );
      return persistedProposal ? { status: "expired" } : null;
    }
    if (stored.proposal.profileId !== profileId) return null;
    return { status: stored.status, ...(stored.operationId ? { operationId: stored.operationId } : {}) };
  }

  function stateFor(): { pending: ReviewPrActionProposal[] } {
    prune();
    return {
      pending: [...proposals.values()]
        .filter((record) => record.status === "pending")
        .map(({ proposal }) => ({
          ...proposal,
          snapshot: withoutReviewPrTeamReviewers(withoutReviewPrMergeMethods(proposal.snapshot)),
        })),
    };
  }

  return {
    inspect,
    prepareUserProposal,
    startInspection,
    startProposal,
    confirm,
    lookupStatus,
    proposalForConfirmation,
    lookupProposalAccess,
    stateFor,
    operations,
  };
}

export type ReviewPrActionService = ReturnType<typeof createReviewPrActionService>;
