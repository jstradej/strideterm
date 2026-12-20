import { watch } from "vue";
import { useAppStore } from "../stores/app.js";
import { useNotificationStore } from "../stores/notifications.js";
import { fireNotificationAlert } from "./useNotificationSound.js";
import { resolveEventProfileId } from "./useNotificationProfileScope.js";
import {
  REVIEW_PROVIDER_IDS,
  REVIEW_PROVIDERS,
  type ReviewProviderId,
} from "../../electron/shared/review-providers.js";

/**
 * Watches Azure DevOps, GitHub and GitLab PR check states for transitions from
 * "pending" to a terminal state (succeeded/failed) and raises a notification
 * center entry + toast for each completed check.
 *
 * Deduplication key is provider:prKey:checkId so each check only notifies once.
 * Startup grace period (5s) seeds seen states without firing toasts.
 */

const STARTUP_GRACE_MS = 5_000;

/**
 * GitLab check rows carry no `id` and use `success` / `failure` states. Derive a stable identity from the pipeline and
 * job ids and map the state onto the `succeeded` / `failed` vocabulary of the other providers. Keep superseded
 * attempts for reconciliation only. A retry gets a new job ID, so a failed predecessor would otherwise linger.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeGitLabChecks(items: any[]): any[] {
  const hasJobs = items.some((item) => item?.kind === "job");
  return items
    .filter((item) => item && !(hasJobs && item.kind === "pipeline"))
    .map((item) => ({
      ...item,
      id: `${item.kind}:${item.pipelineId ?? ""}:${item.jobId ?? ""}:${item.name}`,
      state: item.retried ? "superseded" : gitLabCheckState(item.state),
    }));
}

function gitLabCheckState(state: string): string {
  if (state === "success") return "succeeded";
  if (state === "failure") return "failed";
  return state;
}

/** How each provider's check rows are read; a new provider id fails typecheck until it has an entry. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const CHECK_NORMALIZERS: Record<ReviewProviderId, (items: any[]) => any[]> = {
  "azure-devops": (items) => items,
  github: (items) => items,
  gitlab: normalizeGitLabChecks,
  gitea: (items) => items,
};

function extractChecks(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  prs: Record<string, any>,
  provider: ReviewProviderId,
): Array<{
  prKey: string;
  prTitle: string;
  workspaceId: string;
  connectionId: string;
  profileId: string;
  reviewWorkspaceId: string;
  existingWorkspaceId: string;
  checkId: string;
  checkName: string;
  state: string;
}> {
  const results = [];
  for (const [prKey, summary] of Object.entries(prs || {})) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pr = summary as any;
    const prTitle: string = pr?.pullRequest?.title || prKey;
    const workspaceId: string = pr?.reviewWorkspaceId || pr?.existingWorkspaceId || "";
    const items: unknown[] = pr?.checks?.items || [];
    for (const check of CHECK_NORMALIZERS[provider](items)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const c = check as any;
      if (!c?.id) continue;
      results.push({
        prKey,
        prTitle,
        workspaceId,
        connectionId: String(pr?.connectionId || ""),
        // Carry the PR summary's profileId so resolveEventProfileId can
        // route the pipeline ping authoritatively, even when the PR has no
        // review/existing workspace yet (and the connection lookup in
        // settings would race against a profile-filtered payload).
        profileId: String(pr?.profileId || ""),
        reviewWorkspaceId: String(pr?.reviewWorkspaceId || ""),
        existingWorkspaceId: String(pr?.existingWorkspaceId || ""),
        checkId: String(c.id),
        checkName: String(c.name || c.displayName || "Check"),
        state: String(c.state || ""),
      });
    }
  }
  return results;
}

export function usePipelineNotifications() {
  const appStore = useAppStore();
  const notifStore = useNotificationStore();

  // provider:prKey:checkId → last known state and owning connection
  const seenStates = new Map<string, { state: string; connectionId: string; foregroundGeneration: number }>();
  const startupAt = Date.now();

  const pullRequestsOf = (provider: ReviewProviderId): Record<string, unknown> =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ((appStore.payload as any)?.[REVIEW_PROVIDERS[provider].payloadKey]?.pullRequests as Record<string, unknown>) || {};

  type DeniableConnection = { id: string; accessDenied?: boolean } | null;
  // Only GitHub connections report `accessDenied` (a token that lost access); the other providers have no such state.
  const deniableConnectionsOf: Record<ReviewProviderId, () => DeniableConnection[] | undefined> = {
    github: () => appStore.payload?.github?.connections as DeniableConnection[] | undefined,
    "azure-devops": () => undefined,
    gitlab: () => undefined,
    gitea: () => undefined,
  };

  // Seed initial states so we don't fire for checks already in terminal state at startup
  for (const provider of REVIEW_PROVIDER_IDS) {
    for (const check of extractChecks(pullRequestsOf(provider), provider)) {
      seenStates.set(`${provider}:${check.prKey}:${check.checkId}`, {
        state: check.state,
        connectionId: check.connectionId,
        foregroundGeneration: notifStore.mobileForegroundGeneration,
      });
    }
  }

  function processChecks(prs: Record<string, unknown>, provider: ReviewProviderId) {
    const inStartupGrace = Date.now() - startupAt < STARTUP_GRACE_MS;
    const activeProfileId = appStore.activeProfile?.id || "default";

    const deniedConnections = new Set(
      deniableConnectionsOf[provider]()?.flatMap((connection) =>
        connection?.accessDenied === true ? [connection.id] : [],
      ),
    );
    if (deniedConnections.size) {
      for (const [key, state] of seenStates) {
        if (key.startsWith(`${provider}:`) && deniedConnections.has(state.connectionId)) seenStates.delete(key);
      }
    }

    const checks = extractChecks(prs, provider);
    const foregroundGeneration = notifStore.mobileForegroundGeneration;
    for (const check of checks) {
      if (deniedConnections.has(check.connectionId)) continue;
      const key = `${provider}:${check.prKey}:${check.checkId}`;
      const previous = seenStates.get(key);
      seenStates.set(key, { state: check.state, connectionId: check.connectionId, foregroundGeneration });

      if (inStartupGrace) continue;
      if (!previous) continue;
      const wasRunning = previous.state === "pending" || previous.state === "";
      const isTerminal = check.state === "succeeded" || check.state === "failed";
      if (!wasRunning || !isTerminal) continue;

      // Skip checks whose PR belongs to a different profile. Pipeline state
      // is broadcast to every window via the shared payload, but the toast
      // / sound / dock entry must stay scoped to the active profile so a
      // window viewing profile B doesn't ping for profile A's pipelines.
      // Pass the PR's own profileId (carried from `pr.profileId` in extractChecks)
      // so resolveEventProfileId doesn't need to fall back to the workspace
      // lookup — that lookup races against profile-filtered payloads.
      const eventProfileId = resolveEventProfileId(
        {
          profileId: check.profileId,
          reviewWorkspaceId: check.reviewWorkspaceId,
          existingWorkspaceId: check.existingWorkspaceId,
          connectionId: check.connectionId,
        },
        provider,
        appStore.payload,
      );
      // Drop checks whose profile we can't resolve — same reasoning as in
      // useReviewNotifications: silent fallback to the active profile
      // routes a profile-A ping into whichever window happens to be looking.
      if (!eventProfileId) continue;
      if (eventProfileId !== activeProfileId) continue;

      const icon = check.state === "succeeded" ? "✅" : "❌";
      const title = `${icon} ${check.checkName} — ${check.prTitle}`;
      const body = check.state === "succeeded" ? "Pipeline passed" : "Pipeline failed";
      const meta = {
        provider,
        prKey: check.prKey,
        connectionId: check.connectionId,
        kind: "pipeline",
        checkId: check.checkId,
        checkName: check.checkName,
        checkState: check.state,
        profileId: eventProfileId,
      };
      const event = notifStore.add({
        title,
        body,
        kind: "review",
        tier: 2,
        urgency: check.state === "failed" ? "urgent" : "normal",
        workspaceId: check.workspaceId,
        workspaceName: check.prTitle,
        tabName: "Pipelines",
        viewId: `pipeline:${check.prKey}:${check.checkId}`,
        category: "review",
        meta,
      });
      // Check snapshots have no completion timestamp. Only announce a transition whose pending
      // state was observed during this foreground visit to the profile.
      const interrupt =
        notifStore.canPresentBackgroundTransition(previous.foregroundGeneration) &&
        notifStore.shouldInterruptBackground(event.id);
      if (!interrupt) continue;

      notifStore.pushToast({
        ...event,
        category: "review",
        viewId: `pipeline:${check.prKey}:${check.checkId}`,
        meta,
      });
      fireNotificationAlert(title, body, {
        tier: 2,
        urgency: check.state === "failed" ? "urgent" : "normal",
        sessionKey: `pipeline:${check.prKey}:${check.checkId}`,
        sessionId: notifStore.notificationSessionIdForEvent(event.id),
      });
    }

    // A terminal failure remains actionable only while this same check is
    // failed. Reconcile persisted threads against the current provider
    // snapshot too, so reloads do not leave stale failures in Needs you.
    for (const session of notifStore.sessions) {
      const meta = session.meta;
      if (
        session.state !== "finished" ||
        meta?.provider !== provider ||
        meta?.kind !== "pipeline" ||
        meta?.checkState !== "failed"
      )
        continue;
      const profileId = String(meta.profileId || "");
      if (profileId !== activeProfileId) continue;
      if (meta.aggregateChecks === true) {
        const detailedFailure = notifStore.sessions.some((candidate) => {
          const candidateMeta = candidate.meta;
          return (
            candidate.state === "finished" &&
            candidate.category === "review" &&
            candidateMeta?.kind === "pipeline" &&
            candidateMeta.aggregateChecks !== true &&
            candidateMeta.checkState === "failed" &&
            candidateMeta.provider === provider &&
            candidateMeta.prKey === meta.prKey &&
            candidateMeta.connectionId === meta.connectionId &&
            candidateMeta.profileId === profileId
          );
        });
        const currentChecks = checks.filter(
          (check) =>
            check.state !== "superseded" &&
            check.prKey === meta.prKey &&
            check.connectionId === String(meta.connectionId || "") &&
            resolveEventProfileId(check, provider, appStore.payload) === profileId,
        );
        const recovered =
          currentChecks.length > 0 &&
          currentChecks.every((check) => check.state === "pending" || check.state === "succeeded");
        if (detailedFailure || recovered) notifStore.setState(session.id, "resolved");
        continue;
      }
      const current = checks.find(
        (check) =>
          check.prKey === meta.prKey &&
          check.checkId === meta.checkId &&
          check.connectionId === String(meta.connectionId || "") &&
          resolveEventProfileId(check, provider, appStore.payload) === profileId,
      );
      if (current && ["pending", "succeeded", "superseded"].includes(current.state))
        notifStore.setState(session.id, "resolved");
    }
  }

  for (const provider of REVIEW_PROVIDER_IDS) {
    watch(
      // The connections that can be access-denied are watched too: an access-denied flip must re-run the check pass.
      [() => pullRequestsOf(provider), () => deniableConnectionsOf[provider]()],
      ([prs]) => processChecks(prs as Record<string, unknown>, provider),
      { deep: false, immediate: true },
    );
  }
}
