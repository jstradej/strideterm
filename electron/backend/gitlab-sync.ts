import { isGitLabRequestError, type GitLabApi } from "./gitlab-api.js";
import { matchesGitLabProjectFilters as matchesProjectFilters } from "../shared/gitlab-host.js";
import { buildPullRequestSummary, findWorkspaceForPullRequest } from "./gitlab-pr-summary.js";
import { gitlabThreadToBridgeThread } from "./review-bridge-format.js";
import { buildReviewActivityEvent, parseGitHubReviewSignature, truncateBody } from "./shared/review-activity.js";
import {
  createPullRequestKey,
  parseGitLabPrKey,
  normalizeGitLabChecksForAutomation,
  createConnectionSnapshot,
  parseDate,
} from "./gitlab-utils.js";
import {
  errorText,
  RATE_LIMIT_SKIP_FRACTION,
  projectPathOf,
  matchesFollowedGitLabScope,
  FOLLOW_POLL_BUDGET,
  stampOf,
  ACTIVE_PIPELINE_STATES,
  KNOWN_NOTE_IDS_CAP,
  VANISHED_CHECK_BUDGET,
  mrStateToPrState,
  type GitLabManagerConnection,
  type Raw,
  type SyncWorkspace,
  type SyncOptions,
  type FollowedGitLabMergeRequest,
  type MrExtras,
  type ActivityNote,
} from "./gitlab-manager-support.js";
import type { GitLabManager } from "./gitlab-manager.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- GitLab responses are open-ended JSON decoded by the summary builders */

// ---------------------------------------------------------------------------
// Sync (inbox polling, plan §2.5 / §5.5)
// ---------------------------------------------------------------------------

export async function sync(
  this: GitLabManager,
  { connections = [], workspaces = [], gitSnapshots = {}, activeProfileId = "default" }: SyncOptions = {},
): Promise<Record<string, unknown>> {
  const ids = new Set(connections.map((connection) => connection.id));
  for (const id of this.metadata.keys()) if (!ids.has(id)) this.metadata.delete(id);
  const replacedFollowKeys = new Set<string>();
  const snapshot = await this.syncCore(
    { connections: connections as any, workspaces, gitSnapshots, activeProfileId },
    {
      wantsAutomationClosure: this.wantsAutomationClosure,
      onAutomationClosure: this.onAutomationClosure,
      createConnectionSnapshot: (connection, persistedState) =>
        createConnectionSnapshot(
          { ...(connection as any), capabilities: this.currentCapabilities(connection as Raw) },
          persistedState,
        ),
      fetchConnectionPrs: (connection, token, ctx) =>
        this._fetchGitLabConnectionPrs(connection as any, token, ctx as any),
      keepPullRequestSummary: (key) => !replacedFollowKeys.has(key.toLowerCase()),
      keepReviewActivity: (event, fresh) => {
        const key = (event as { prKey?: unknown } | null)?.prKey;
        return typeof key !== "string" || !fresh || !replacedFollowKeys.has(key.toLowerCase());
      },
      persistTrackedPullRequest: async (key, patch) => {
        const replaced = Symbol();
        const {
          lastSeenActivityAt: _seen,
          reviewWorkspaceId: _reviewWorkspace,
          gitlabFollowObservedGeneration: observedGeneration,
          ...syncOwned
        } = patch;
        try {
          await this.reviewStore.upsertTrackedPullRequest(key, syncOwned, (current) => {
            const followed = current?.gitlabFollow as FollowedGitLabMergeRequest | undefined;
            if ((followed?.generation ?? null) !== (observedGeneration ?? null)) throw replaced;
          });
          return true;
        } catch (error) {
          if (error !== replaced) throw error;
          replacedFollowKeys.add(key.toLowerCase());
          return false;
        }
      },
      isPrResolved: (existing) => (existing?.pullRequest as Raw | undefined)?.state !== "open",
      resolveStalePr: (ws, existing, conn, token) =>
        this._resolveStaleGitLabPr(ws as SyncWorkspace, existing, conn as any, token),
    },
  );
  return snapshot as unknown as Record<string, unknown>;
}

/** The connection's rate-limit state says the next cycle should wait (plan §5.5 "Polling a rozpočet"). */
export function rateLimitedUntil(this: GitLabManager, connection: GitLabManagerConnection): number | null {
  const state = this.gl.getRateLimitState(connection);
  if (!state) return null;
  const now = this.now();
  if (state.blockedUntil && state.blockedUntil > now) return state.blockedUntil;
  if (
    state.limit &&
    state.remaining !== null &&
    state.remaining < state.limit * RATE_LIMIT_SKIP_FRACTION &&
    state.resetAt &&
    state.resetAt > now
  ) {
    return state.resetAt;
  }
  return null;
}

/** A skipped or aborted cycle re-emits the connection's previous summaries so `syncCore` does not empty its inbox. */
export function reemitPrevious(this: GitLabManager, connection: GitLabManagerConnection, ctx: Raw): void {
  const seen = new Set<string>();
  const inbox = this.snapshot.inbox as unknown as Record<string, Raw[]>;
  for (const list of Object.values(inbox)) {
    for (const summary of list || []) {
      if (summary.connectionId !== connection.id || seen.has(summary.prKey)) continue;
      seen.add(summary.prKey);
      ctx.visibleSummaries.push(summary);
      ctx.trackedPullRequests[summary.prKey] = { ...(this.reviewStore.getTrackedPullRequest(summary.prKey) || {}) };
    }
  }
}

export async function _fetchGitLabConnectionPrs(
  this: GitLabManager,
  rawConnection: Raw,
  token: string,
  ctx: {
    workspaces: SyncWorkspace[];
    gitSnapshots: Record<string, unknown>;
    activeProfileId: string;
    seedingConnection: boolean;
    visibleSummaries: Raw[];
    trackedPullRequests: Record<string, Record<string, unknown>>;
    detailMap: Record<string, Raw>;
    newActivityEvents: unknown[];
    /** The connection's entry of the snapshot being built; `partial` / `partialReason` are set on it. */
    connectionSnapshot?: Raw;
  },
): Promise<void | { skipped: true }> {
  const connection = this.apiConnection(rawConnection);
  const { workspaces, gitSnapshots, activeProfileId, seedingConnection, visibleSummaries } = ctx;
  const wait = this.rateLimitedUntil(connection);
  if (wait !== null) {
    this.log.debug("GitLab poll skipped while rate limited", { connectionId: connection.id, until: wait });
    this.reemitPrevious(connection, ctx);
    const previous = this.snapshot.connections.find((entry) => entry.id === connection.id) as Raw | undefined;
    if (ctx.connectionSnapshot && previous?.partial) {
      ctx.connectionSnapshot.partial = true;
      ctx.connectionSnapshot.partialReason = String(previous.partialReason || "");
    }
    // Not a healthy poll: the connection keeps its previous status, error and last-success stamp.
    return { skipped: true };
  }

  const me = await this.currentIdentity(connection, token);
  const myId = Number(me.id);
  const summaryConnection = { ...connection, currentUserId: me.id, currentUserLogin: me.login };

  // Three full lists every cycle (no `updated_after`): syncCore treats a missing MR as gone (plan §2.5).
  const candidates = new Map<string, { mr: Raw; assigned: boolean; followed?: FollowedGitLabMergeRequest }>();
  const collect = (items: Raw[], assigned: boolean) => {
    for (const mr of items) {
      if (!mr?.project_id || !mr?.iid) continue;
      if (!matchesProjectFilters(projectPathOf(mr), connection.projectFilters)) continue;
      this.rememberProjectPath(connection.id, mr.project_id, projectPathOf(mr));
      const prKey = createPullRequestKey(connection.id, mr.project_id, mr.iid);
      const known = candidates.get(prKey);
      if (known) known.assigned = known.assigned || assigned;
      else candidates.set(prKey, { mr, assigned });
    }
  };
  const cutLists: string[] = [];
  const list = async (label: string, query: Parameters<GitLabApi["listMergeRequests"]>[2]): Promise<Raw[]> => {
    const page = await this.gl.listMergeRequests(connection, token, query);
    if (page.partial) cutLists.push(label);
    return page.items as Raw[];
  };
  collect(await list("created by you", { scope: "created_by_me" }), false);
  collect(await list("assigned to you", { scope: "assigned_to_me" }), true);
  if (Number.isSafeInteger(myId) && myId > 0) {
    collect(await list("where you are a reviewer", { reviewerId: myId }), false);
  } else {
    throw new Error("GitLab user id is not known. Re-verify the connection.");
  }
  const identity = { id: String(me.id), login: String(me.login || "").toLowerCase() };
  const followedEntries = Object.entries(this.reviewStore.getState().trackedPullRequests || {}).flatMap(
    ([prKey, tracked]) => {
      const followed = tracked.gitlabFollow as FollowedGitLabMergeRequest | undefined;
      const parsed = parseGitLabPrKey(prKey);
      if (
        tracked.connectionId !== connection.id ||
        !parsed ||
        parsed.connectionId !== connection.id ||
        !matchesFollowedGitLabScope(followed, connection, identity) ||
        followed.projectId !== parsed.projectId ||
        followed.iid !== parsed.iid ||
        tracked.gitlabFollowState === "merged" ||
        tracked.gitlabFollowState === "closed"
      ) {
        return [];
      }
      return [{ prKey, followed, parsed }];
    },
  );
  for (const entry of followedEntries) {
    const listed = candidates.get(entry.prKey);
    if (listed) listed.followed = entry.followed;
  }
  const followedToPoll = followedEntries.filter((entry) => !candidates.has(entry.prKey));
  const followCursor = followedToPoll.length
    ? (this.followedCursor.get(connection.id) ?? 0) % followedToPoll.length
    : 0;
  const followedBatch = [...followedToPoll.slice(followCursor), ...followedToPoll.slice(0, followCursor)].slice(
    0,
    FOLLOW_POLL_BUDGET,
  );
  this.followedCursor.set(connection.id, followCursor + followedBatch.length);
  for (const entry of followedBatch) {
    try {
      const mr = await this.gl.getMergeRequest(connection, token, entry.parsed.projectId, entry.parsed.iid);
      if (
        Number(mr.project_id) !== entry.followed.projectId ||
        Number(mr.iid) !== entry.followed.iid ||
        projectPathOf(mr).toLowerCase() !== entry.followed.projectPath.toLowerCase() ||
        !matchesProjectFilters(projectPathOf(mr), connection.projectFilters)
      ) {
        continue;
      }
      this.rememberProjectPath(connection.id, mr.project_id, projectPathOf(mr));
      candidates.set(entry.prKey, { mr, assigned: false, followed: entry.followed });
    } catch (error) {
      this.log.debug("GitLab followed merge request poll failed", { prKey: entry.prKey, err: errorText(error) });
    }
  }
  if (ctx.connectionSnapshot && cutLists.length) {
    ctx.connectionSnapshot.partial = true;
    ctx.connectionSnapshot.partialReason = `GitLab returned more merge requests than were read (${cutLists.join(", ")}); some are not shown. Narrow the project filters of this connection.`;
  }

  const profileWorkspaces = this.profileWorkspaces(workspaces, connection, activeProfileId);
  const { projects } = this.metadataFor(connection, token);
  const buildFor = (prKey: string, listMr: Raw, extras: MrExtras | undefined, tracked: Raw) => {
    const mr = extras ? { ...extras.mr, ...listMr } : listMr;
    const project = projects.get(Number(mr.project_id))?.value;
    return buildPullRequestSummary(summaryConnection, mr, {
      reviewers: extras?.reviewers,
      approvals: extras?.approvals,
      approvalState: extras?.approvalState,
      discussions: extras?.discussions,
      headPipeline: extras?.headPipeline,
      pipelineJobs: extras?.pipelineJobs,
      commitStatuses: extras?.commitStatuses,
      project,
      tracked,
      workspaces: profileWorkspaces,
      gitSnapshots,
      activeProfileId,
    });
  };

  // Plan which MRs get fetched this cycle: workspace MRs first, then changed ones, then pipeline refreshes.
  type Plan = {
    prKey: string;
    mr: Raw;
    assigned: boolean;
    tracked: Raw;
    cached?: MrExtras;
    mode: "full" | "pipeline" | "none";
    rank: number;
    order: number;
  };
  const plans: Plan[] = [];
  for (const [prKey, { mr, assigned }] of candidates) {
    const tracked = (this.reviewStore.getTrackedPullRequest(prKey) || {}) as Raw;
    const cached = this.hydration.get(prKey);
    const fresh = Boolean(cached && cached.stamp === stampOf(mr));
    const provisional = buildFor(prKey, mr, cached, tracked).summary;
    const hasWorkspace = Boolean(provisional.reviewWorkspaceId) || this.openedDetails.has(prKey);
    const pipelineActive = ACTIVE_PIPELINE_STATES.has(String(cached?.headPipeline?.status || mr.head_pipeline?.status));
    let mode: Plan["mode"] = "none";
    if (!fresh) mode = "full";
    else if (
      hasWorkspace ||
      pipelineActive ||
      this.wantsAutomationChecks(provisional) ||
      Boolean(candidates.get(prKey)?.followed)
    )
      mode = "pipeline";
    plans.push({
      prKey,
      mr,
      assigned,
      tracked,
      cached,
      mode,
      rank: hasWorkspace ? 0 : mode === "full" ? 1 : 2,
      order: plans.length,
    });
  }
  // A stale MR (never or out-of-date hydrated) must not starve behind workspace / opened-detail pipeline refreshes,
  // and those refreshes must not starve each other: stale MRs get at least half the budget (all of what the pipeline
  // refreshes do not need), and the pipeline refreshes take turns through a per-connection cursor.
  const fullPlans = plans.filter((plan) => plan.mode === "full").sort((a, b) => a.rank - b.rank || a.order - b.order);
  const pipelinePlans = plans
    .filter((plan) => plan.mode === "pipeline")
    .sort((a, b) => a.rank - b.rank || a.order - b.order);
  const fullTaken = fullPlans.slice(
    0,
    Math.max(Math.ceil(this.hydrationBudget / 2), this.hydrationBudget - pipelinePlans.length),
  );
  const pipelineSlots = Math.min(pipelinePlans.length, this.hydrationBudget - fullTaken.length);
  const cursor = pipelinePlans.length ? (this.pipelineCursor.get(connection.id) ?? 0) % pipelinePlans.length : 0;
  const pipelineTaken = [...pipelinePlans.slice(cursor), ...pipelinePlans.slice(0, cursor)].slice(0, pipelineSlots);
  this.pipelineCursor.set(connection.id, cursor + pipelineSlots);
  const todo = [...fullTaken, ...pipelineTaken].sort((a, b) => a.rank - b.rank || a.order - b.order);
  const hydratedNow = new Set<string>();
  for (const plan of todo) {
    // A mutation or detail refresh can supersede this poll while another MR is loading.
    if (this.hydration.get(plan.prKey) !== plan.cached) continue;
    const owner = {};
    this.pollWriters.set(plan.prKey, owner);
    try {
      const extras =
        plan.mode === "full" || !plan.cached
          ? await this.loadExtras(connection, token, plan.mr, { discussions: true })
          : await this.refreshPipeline(connection, token, plan.mr, plan.cached, {
              reviewers: Boolean(candidates.get(plan.prKey)?.followed),
            });
      if (this.pollWriters.get(plan.prKey) !== owner) continue;
      this.hydration.set(plan.prKey, extras);
      hydratedNow.add(plan.prKey);
    } catch (error) {
      // One MR that cannot be hydrated must not fail the connection; auth and rate-limit problems already
      // surfaced on the list requests above.
      this.log.warn("merge request detail fetch failed; keeping the last known data", {
        prKey: plan.prKey,
        err: errorText(error),
      });
    } finally {
      if (this.pollWriters.get(plan.prKey) === owner) this.pollWriters.delete(plan.prKey);
    }
  }

  const seenKeys = new Set<string>();
  for (const plan of plans) {
    const { prKey, mr, assigned, tracked } = plan;
    const followed = candidates.get(prKey)?.followed;
    seenKeys.add(prKey);
    const extras = this.hydration.get(prKey);
    const hasExtras = Boolean(extras?.discussions);
    const built = buildFor(prKey, mr, extras, tracked);
    const summary = built.summary;
    summary.followed = Boolean(followed);
    const internals = built.internals;
    if (!hasExtras) {
      // Nothing was fetched yet (restart, or over budget): carry the tracked signatures so no false event fires,
      // and keep what an earlier detail load put in the snapshot.
      internals.reviewStateSignature = tracked.lastReviewStateSignature ?? internals.reviewStateSignature;
      internals.checksSignature = tracked.lastChecksSignature ?? internals.checksSignature;
      summary.diffRefsPending = false;
    }
    internals.hydrated = hasExtras;
    internals.activityNotes = extras?.discussions
      ? this.collectActivityNotes(extras.discussions, summaryConnection)
      : [];
    internals.mergeStatus = String(summary.detailedMergeStatus || "");
    summary.notificationInterest = followed ? "followed" : assigned && summary.role !== "author" ? "assigned" : "inbox";
    if (!followed || summary.pullRequest?.state === "open") visibleSummaries.push(summary);

    const { events, lastNotifiedActivityAt } = this._detectGitLabReviewActivityDeltas({
      tracked,
      summary,
      internals,
      seedingConnection: seedingConnection || Boolean(followed && tracked.gitlabFollowBaseline !== followed.generation),
    });
    const followState = String(summary.pullRequest?.state || "open");
    const followBaseline = followed?.generation || null;
    const sameFollow = Boolean(followBaseline && tracked.gitlabFollowBaseline === followBaseline);
    const checkHead = String(summary.headSha || "");
    const sameCheckHead = sameFollow && tracked.gitlabFollowCheckHead === checkHead;
    const checksComplete = Boolean(
      followed && hydratedNow.has(prKey) && !extras?.checksIncomplete && extras?.mr.sha === checkHead && checkHead,
    );
    const nextFollowCheckState = checksComplete
      ? summary.checks?.state === "failure"
        ? "failed"
        : summary.checks?.state === "pending"
          ? "pending"
          : summary.checks?.state === "success"
            ? "passed"
            : null
      : null;
    const previousFollowCheckState = sameCheckHead ? tracked.gitlabFollowCheckState : null;
    if (
      followed &&
      checksComplete &&
      previousFollowCheckState &&
      nextFollowCheckState &&
      nextFollowCheckState !== "pending" &&
      previousFollowCheckState !== nextFollowCheckState &&
      !events.some(
        (event) => event.kind === (nextFollowCheckState === "passed" ? "pr-checks-passed" : "pr-checks-failed"),
      )
    ) {
      events.push(
        buildReviewActivityEvent({
          provider: "gitlab",
          summary: summary as unknown as Parameters<typeof buildReviewActivityEvent>[0]["summary"],
          kind: nextFollowCheckState === "passed" ? "pr-checks-passed" : "pr-checks-failed",
          at: new Date(this.now()).toISOString(),
          title: `Checks ${nextFollowCheckState} on ${summary.repository?.fullName} !${summary.iid}`,
          body: truncateBody(String(summary.pullRequest?.title || "")),
          urgency: nextFollowCheckState === "failed" ? "urgent" : "normal",
        }),
      );
    }
    const requestedReviewersComplete = Boolean(followed && hydratedNow.has(prKey) && extras?.reviewersComplete);
    const requestedReviewers = requestedReviewersComplete
      ? ((summary.reviewerSummary?.reviewers || []) as Array<{ login?: string; isRequested?: boolean }>)
          .filter((reviewer) => reviewer.isRequested && reviewer.login)
          .map((reviewer) => String(reviewer.login).toLowerCase())
          .sort()
      : null;
    const previousRequestedReviewers =
      sameFollow && Array.isArray(tracked.gitlabFollowReviewerRequests)
        ? (tracked.gitlabFollowReviewerRequests as string[])
        : null;
    if (previousRequestedReviewers && requestedReviewers) {
      const previous = new Set(previousRequestedReviewers);
      const added = requestedReviewers.filter((username) => !previous.has(username) && username !== identity.login);
      if (added.length) {
        events.push(
          buildReviewActivityEvent({
            provider: "gitlab",
            summary: summary as unknown as Parameters<typeof buildReviewActivityEvent>[0]["summary"],
            kind: "pr-reviewer-requested",
            at: new Date(this.now()).toISOString(),
            title: `Review requested on ${summary.repository?.fullName} !${summary.iid}`,
            body: truncateBody(added.map((username) => `@${username}`).join(", ")),
          }),
        );
      }
    }
    ctx.newActivityEvents.push(...events);

    if (hydratedNow.has(prKey)) {
      if (this.wantsAutomationChecks(summary)) {
        const incomplete = extras?.checksIncomplete || extras?.mr.sha !== summary.headSha;
        this.onAutomationChecks?.(
          normalizeGitLabChecksForAutomation(summary, incomplete),
          new Date(this.now()).toISOString(),
        );
      }
      if (extras?.discussionsComplete) await this.syncBridge(summary);
    }

    const knownNoteIds = hasExtras
      ? this.nextKnownNoteIds(tracked, internals.activityNotes as ActivityNote[])
      : (tracked.knownNoteIds as string[] | undefined) || [];
    ctx.trackedPullRequests[prKey] = {
      ...tracked,
      key: prKey,
      connectionId: connection.id,
      projectId: summary.projectId,
      iid: summary.iid,
      reviewWorkspaceId: summary.reviewWorkspaceId || tracked.reviewWorkspaceId || "",
      lastRemoteActivityAt: summary.lastRemoteActivityAt,
      lastReviewStateSignature: internals.reviewStateSignature,
      lastHeadSha: internals.headSha,
      lastDraftState: summary.draft === true ? "draft" : "ready",
      lastChecksSignature: internals.checksSignature,
      lastMergeStatus: internals.mergeStatus,
      lastState: followState,
      lastRole: summary.role,
      knownNoteIds,
      lastSeenActivityAt: tracked.lastSeenActivityAt || null,
      lastNotifiedActivityAt,
      gitlabFollow: followed || null,
      gitlabFollowObservedGeneration:
        (tracked.gitlabFollow as FollowedGitLabMergeRequest | undefined)?.generation ?? null,
      gitlabFollowBaseline: followed?.generation || null,
      gitlabFollowState: followed ? followState : null,
      gitlabFollowCheckHead: followed ? checkHead || null : null,
      gitlabFollowCheckState: followed
        ? checksComplete
          ? nextFollowCheckState
          : sameCheckHead
            ? tracked.gitlabFollowCheckState || null
            : null
        : null,
      gitlabFollowReviewerRequests: followed
        ? requestedReviewers || (sameFollow ? tracked.gitlabFollowReviewerRequests || null : null)
        : null,
    };
    const existing = ctx.detailMap[prKey] || {};
    const preserved: Raw = {};
    if (!hasExtras) {
      for (const key of [
        "threads",
        "timeline",
        "checks",
        "reviewerSummary",
        "approvals",
        "reviewers",
        "headPipeline",
      ]) {
        if (existing[key] !== undefined) preserved[key] = existing[key];
      }
    }
    ctx.detailMap[prKey] = { ...existing, ...summary, ...preserved };
  }
  // An MR that left the inbox no longer needs its opened-detail priority (it would only waste budget).
  for (const key of [...this.openedDetails]) {
    if (key.startsWith(`${connection.id}:`) && !seenKeys.has(key)) this.openedDetails.delete(key);
  }
  for (const key of this.hydration.keys()) {
    if (key.startsWith(`${connection.id}:`) && !seenKeys.has(key) && !this.hasWorkspaceFor(key, profileWorkspaces)) {
      this.hydration.delete(key);
    }
  }
  await this.confirmVanished(connection, token, ctx, seenKeys, summaryConnection);
}

export function hasWorkspaceFor(this: GitLabManager, prKey: string, workspaces: SyncWorkspace[]): boolean {
  return Boolean(findWorkspaceForPullRequest(workspaces as any, prKey));
}

/** The bridge mirrors threads; it is fed only with a complete thread list (it re-creates all threads on every sync). */
export async function syncBridge(this: GitLabManager, summary: Raw): Promise<void> {
  const bridgeStore = this.reviewBridgeStore as any;
  if (!bridgeStore?.syncPullRequest) return;
  try {
    await bridgeStore.syncPullRequest({
      ...summary,
      threads: (summary.threads || []).map(gitlabThreadToBridgeThread),
    });
  } catch (error) {
    this.log.warn("review bridge sync failed", { prKey: summary.prKey, err: errorText(error) });
  }
}

export function collectActivityNotes(
  this: GitLabManager,
  discussions: Raw[],
  me: { currentUserId?: string; currentUserLogin?: string },
): ActivityNote[] {
  const notes: ActivityNote[] = [];
  const myId = String(me.currentUserId || "");
  const myLogin = String(me.currentUserLogin || "").toLowerCase();
  for (const discussion of discussions) {
    for (const note of discussion?.notes || []) {
      if (note?.system) continue;
      const author = note.author || {};
      const mine = myId
        ? String(author.id) === myId
        : Boolean(myLogin) && String(author.username || "").toLowerCase() === myLogin;
      if (mine) continue;
      notes.push({
        id: String(note.id),
        discussionId: String(discussion.id),
        overview: !note.position,
        authorLogin: String(author.username || ""),
        authorName: String(author.name || author.username || "Someone"),
        body: String(note.body || ""),
        at: String(note.updated_at || note.created_at || ""),
      });
    }
  }
  return notes;
}

export function nextKnownNoteIds(this: GitLabManager, tracked: Raw, notes: ActivityNote[]): string[] {
  const ids = new Set<string>((tracked.knownNoteIds as string[] | undefined) || []);
  for (const note of [...notes].sort((a, b) => parseDate(a.at) - parseDate(b.at))) ids.add(note.id);
  return [...ids].slice(-KNOWN_NOTE_IDS_CAP);
}

/**
 * MRs that were open last cycle and are missing now: confirm with one GET each (bounded), because a missing MR
 * may be merged, closed or simply out of reach. Only a real merged/closed answer raises an event.
 */
export async function confirmVanished(
  this: GitLabManager,
  connection: GitLabManagerConnection,
  token: string,
  ctx: Raw,
  seenKeys: Set<string>,
  summaryConnection: Raw,
): Promise<void> {
  if (ctx.seedingConnection) return;
  const tracked = this.reviewStore.getState().trackedPullRequests || {};
  const pending = (Object.entries(tracked) as Array<[string, Raw]>).filter(
    ([prKey, entry]) =>
      entry.connectionId === connection.id &&
      entry.lastState === "open" &&
      !seenKeys.has(prKey) &&
      entry.lastRole &&
      entry.lastRole !== "observer" &&
      parseGitLabPrKey(prKey),
  );
  // Rotate the start so a long list (or entries that keep failing) cannot starve the later ones.
  const cursor = pending.length ? (this.vanishedCursor.get(connection.id) ?? 0) % pending.length : 0;
  const batch = [...pending.slice(cursor), ...pending.slice(0, cursor)].slice(0, VANISHED_CHECK_BUDGET);
  this.vanishedCursor.set(connection.id, cursor + batch.length);
  for (const [prKey, entry] of batch) {
    const parsed = parseGitLabPrKey(prKey)!;
    try {
      const mr = await this.gl.getMergeRequest(connection, token, parsed.projectId, parsed.iid);
      const state = mrStateToPrState(mr?.state);
      if (state !== "merged" && state !== "closed") {
        // Still open but no longer in any of the user's lists (removed as reviewer, reassigned): stop re-checking
        // it every cycle. It is picked up again with a fresh role when it re-enters the inbox.
        await this.reviewStore.upsertTrackedPullRequest(prKey, { lastRole: "observer" });
        continue;
      }
      const { summary, internals } = buildPullRequestSummary(summaryConnection as any, mr, { tracked: entry });
      const { events } = this._detectGitLabReviewActivityDeltas({
        tracked: entry,
        summary,
        internals,
        seedingConnection: false,
      });
      ctx.newActivityEvents.push(...events);
      await this.reviewStore.upsertTrackedPullRequest(prKey, { lastState: state });
    } catch (error) {
      this.log.warn("could not confirm a merge request that left the inbox", { prKey, err: errorText(error) });
    }
  }
}

/**
 * Stale/inactive MR with an open workspace: ask GitLab for its state. A real `merged`/`closed` is terminal;
 * anything else (including 404, which may only mean lost access) returns null so the next poll retries and an
 * existing workspace is never mislabeled as closed.
 */
export async function _resolveStaleGitLabPr(
  this: GitLabManager,
  ws: SyncWorkspace,
  existing: Record<string, unknown> | undefined,
  conn: Raw,
  token: string,
): Promise<Record<string, unknown> | null> {
  const prKey = String(ws.review?.prKey || "");
  const parsed = parseGitLabPrKey(prKey);
  if (!parsed) return null;
  try {
    const connection = this.apiConnection(conn);
    const mr = await this.gl.getMergeRequest(connection, token, parsed.projectId, parsed.iid);
    const state = mrStateToPrState(mr?.state);
    if (!state) return null;
    const priorPr = ((existing?.pullRequest as Raw) || ws.review?.pullRequest || {}) as Raw;
    return {
      ...(existing || {}),
      connectionId: ws.review?.connectionId,
      repository: ws.review?.repository,
      pullRequest: {
        ...priorPr,
        state,
        mergedAt: mr.merged_at || null,
        closedAt: mr.closed_at || null,
      },
    };
  } catch (error) {
    this.log.warn("stale merge request check failed, will retry next poll", {
      prKey,
      status: isGitLabRequestError(error) ? error.status : undefined,
      err: errorText(error),
    });
    return null;
  }
}

/** True when an already-tracked MR just became one the user has to review (see the call site). */
export function _reviewRequestedLater(
  this: GitLabManager,
  tracked: Raw,
  summary: Raw,
  internals: Raw,
  myLogin: string,
): boolean {
  if (summary.role !== "reviewer") return false;
  if (tracked.lastRole && tracked.lastRole !== "reviewer") return true;
  const previous = parseGitHubReviewSignature(tracked.lastReviewStateSignature as string | undefined);
  const current = parseGitHubReviewSignature(internals.reviewStateSignature as string | undefined);
  const mine = (map: Map<string, string>) =>
    [...map.entries()].find(([login]) => login.toLowerCase() === myLogin)?.[1]?.split(":")[0] || "";
  // Re-requested: the user had answered (approved / changes requested / commented) and is "pending" again.
  return Boolean(mine(previous)) && mine(previous) !== "pending" && mine(current) === "pending";
}
