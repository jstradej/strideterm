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
 * job ids and map the state onto the `succeeded` / `failed` vocabulary of the other providers. A superseded (retried)
 * attempt and a pipeline row whose jobs are listed are skipped so one run notifies once.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeGitLabChecks(items: any[]): any[] {
  const hasJobs = items.some((item) => item?.kind === "job");
  return items
    .filter((item) => item && !item.retried && !(hasJobs && item.kind === "pipeline"))
    .map((item) => ({
      ...item,
      id: `${item.kind}:${item.pipelineId ?? ""}:${item.jobId ?? ""}:${item.name}`,
      state: item.state === "success" ? "succeeded" : item.state === "failure" ? "failed" : item.state,
    }));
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
  const seenStates = new Map<string, { state: string; connectionId: string }>();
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

    for (const check of extractChecks(prs, provider)) {
      if (deniedConnections.has(check.connectionId)) continue;
      const key = `${provider}:${check.prKey}:${check.checkId}`;
      const prev = seenStates.get(key)?.state;
      seenStates.set(key, { state: check.state, connectionId: check.connectionId });

      if (inStartupGrace) continue;
      if (prev === undefined) continue; // first time — don't notify
      const wasRunning = prev === "pending" || prev === "";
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

      notifStore.add({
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
        meta: {
          provider,
          prKey: check.prKey,
          connectionId: check.connectionId,
          kind: "pipeline",
          checkId: check.checkId,
          checkName: check.checkName,
          checkState: check.state,
          profileId: eventProfileId,
        },
      });

      fireNotificationAlert(title, body, {
        tier: 2,
        urgency: check.state === "failed" ? "urgent" : "normal",
        sessionKey: `pipeline:${check.prKey}:${check.checkId}`,
      });
    }
  }

  for (const provider of REVIEW_PROVIDER_IDS) {
    watch(
      // The connections that can be access-denied are watched too: an access-denied flip must re-run the check pass.
      [() => pullRequestsOf(provider), () => deniableConnectionsOf[provider]()],
      ([prs]) => processChecks(prs as Record<string, unknown>, provider),
      { deep: false },
    );
  }
}
