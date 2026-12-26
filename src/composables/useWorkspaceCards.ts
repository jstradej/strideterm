import { computed } from "vue";
import { useAppStore } from "../stores/app.js";
import { useGitUiStore } from "../stores/git-ui.js";
import { useNotificationInbox } from "./useNotificationInbox.js";
import { buildWorkspaceCards } from "../app/workspace-render.js";
import { lastUnmergedWorktrees } from "./useUnmergedWorktrees.js";
import { resolveWorkspaceStatusCue, type WorkspaceStatusCue } from "../app/workspace-status.js";
import { closedPrCleanupProvider } from "../components/layout/useSidebarWorkspaceMenu.js";
import {
  assertNever,
  REVIEW_PROVIDERS,
  reviewProviderInfo,
  type ReviewProviderId,
} from "../../electron/shared/review-providers.js";
import { gitHubWorkItemOrigin } from "../../electron/shared/github-work-item.js";
import {
  matchesGitHubWorkspacePullRequestCheckout,
  type GitHubWorkspacePullRequest,
} from "../../electron/shared/github-workspace-pr.js";
import type { GitSnapshot, WorkspaceState } from "../../electron/shared/types/state.js";

interface LiveTask {
  state?: string;
  currentRound?: number;
  maxRounds?: number;
}

interface AttentionLike {
  count?: number;
  alerts?: Array<{ title?: string; kind?: string; exitCode?: number; at?: string }>;
  latestAt?: string;
}

interface PrEntry {
  pullRequest?: {
    status?: string;
    closedDate?: string;
    mergedAt?: string;
    closedAt?: string;
    updatedAt?: string;
    state?: string;
  };
  checks?: { failedCount?: number; pendingCount?: number; passedCount?: number };
  lastActivityAt?: string | null;
}

interface AzureDevopsWithPrs {
  pullRequests?: Record<string, PrEntry>;
}

export interface WorkspaceCardData {
  id: string;
  active: boolean;
  attentionCount: number;
  attentionFresh: boolean;
  depth: number;
  name: string;
  githubPullRequestLink?: GitHubWorkspacePullRequest;
  [key: string]: unknown;
}

/** The one workspace → card mapping and status dot, shared by the sidebar and the dashboard. */
export function useWorkspaceCards() {
  const store = useAppStore();
  const gitUiStore = useGitUiStore();
  const { pendingByWorkspace } = useNotificationInbox();

  const githubHosts = computed(() => {
    const profileId = String(store.myActiveProfileId || "default");
    const connections = (store.payload?.github?.connections || []) as Array<{
      id: string;
      profileId?: string;
      enabled?: boolean;
      accessDenied?: boolean;
      hostUrl?: string;
    }>;
    return new Map(
      connections
        .filter(
          (connection) =>
            connection.enabled !== false &&
            connection.accessDenied !== true &&
            (connection.profileId || "default") === profileId,
        )
        .map((connection) => [connection.id, connection.hostUrl || "https://github.com"]),
    );
  });

  const workspaceCards = computed((): WorkspaceCardData[] => {
    const payload = store.payload;
    if (!payload) return [];
    const unmerged = lastUnmergedWorktrees(String(store.myActiveProfileId || "default"));
    const branchStatuses = new Map(unmerged?.statuses?.map((status) => [status.workspaceId, status]));
    const prEntries = (provider: ReviewProviderId): Record<string, PrEntry> | undefined =>
      (payload[REVIEW_PROVIDERS[provider].payloadKey] as AzureDevopsWithPrs | undefined)?.pullRequests;
    const cards = buildWorkspaceCards({
      workspaces: store.filteredWorkspaces,
      activeWorkspaceId: store.myActiveWorkspaceId || "",
      // Sidebar cards read only the six light git fields — pull from gitSummaries
      // (present for every workspace on the remote slim core) rather than the full
      // per-workspace snapshot, which is fetched on demand only for mounted panes.
      getGitSnapshot: (id) => store.getGitSummary(id) as GitSnapshot | null | undefined,
      getWorkspaceAttention: (id) => {
        const activity = store.getWorkspaceAttentionForId(id) as AttentionLike | null;
        const requests = pendingByWorkspace.value.get(id) ?? [];
        const count = requests.length;
        const source = requests[0]?.tabName;
        return {
          count,
          latestAt: requests[0]?.latestAt,
          lastActivityAt: activity?.latestAt,
          tooltip: count
            ? `${count} ${count === 1 ? "alert needs" : "alerts need"} your attention${source ? ` · ${source}` : ""}`
            : "",
        };
      },
      taskRunnerSnapshot: (payload.taskRunner as Record<string, LiveTask>) || null,
      sessionActivities: payload.attention?.sessions ?? null,
      getBranchStatus: (id) => branchStatuses.get(id),
      getChecks: (workspace) => {
        const prKey = workspace.review?.prKey;
        if (!prKey) return null;
        const info = reviewProviderInfo(workspace.review?.provider);
        return (info && prEntries(info.id)?.[prKey]?.checks) || null;
      },
      getPrStatus: (workspace) => {
        const prKey = workspace.review?.prKey;
        if (!prKey) return null;
        const info = reviewProviderInfo(workspace.review?.provider);
        if (!info) return null;
        const entry = prEntries(info.id)?.[prKey];
        const lastActivityAt = entry?.lastActivityAt;
        switch (info.id) {
          case "azure-devops": {
            const prData = entry?.pullRequest;
            const status = prData?.status;
            if (status === "completed")
              return { status: "completed", closedDate: prData?.closedDate || undefined, lastActivityAt };
            if (status === "abandoned")
              return { status: "abandoned", closedDate: prData?.closedDate || undefined, lastActivityAt };
            return { status: "active", lastActivityAt };
          }
          case "github":
          case "gitea":
          case "gitlab": {
            // GitHub and GitLab share the merged / closed / open state vocabulary.
            const pr = entry?.pullRequest;
            if (pr?.mergedAt) return { status: "completed", closedDate: pr.mergedAt, lastActivityAt };
            if (pr && pr.state !== "open")
              return { status: "abandoned", closedDate: pr.closedAt || pr.updatedAt || undefined, lastActivityAt };
            return { status: "active", lastActivityAt };
          }
          default:
            return assertNever(info.id, "Unhandled review provider");
        }
      },
    }) as WorkspaceCardData[];
    return cards.map((card) => {
      const status = payload.automations?.byWorkspaceId[card.id] as
        { state?: string; nextRunAt?: string | null } | undefined;
      const workspace = store.filteredWorkspaces.find((workspace) => workspace.id === card.id);
      const definition = workspace?.automation;
      const automationSummary =
        card.kind === "automation"
          ? status?.state === "awaiting-user"
            ? "Waiting for you"
            : status?.state === "running" || status?.state === "starting"
              ? "Running"
              : !definition?.enabled
                ? `Disabled${definition?.disabledReason ? ` · ${definition.disabledReason}` : ""}`
                : status?.nextRunAt
                  ? `Next · ${new Date(status.nextRunAt).toLocaleString()}`
                  : "Enabled"
          : undefined;
      return {
        ...card,
        notMerged: unmerged?.rows?.filter((row) => row.commits > 0 && row.ownerWorkspaceId === card.id).length ?? 0,
        ...(automationSummary
          ? {
              summary: automationSummary,
              automationState: status?.state || (definition?.enabled ? "idle" : "disabled"),
              automationNextRunAt: status?.nextRunAt,
              automationDisabledReason: definition?.disabledReason,
            }
          : {}),
        cleanupBusy: !!closedPrCleanupProvider(card.kind) && store.isAzureClosedPrCleanupBusy(card.id),
        cleanupLabel: closedPrCleanupProvider(card.kind)
          ? `${closedPrCleanupProvider(card.kind)!.label} ${closedPrCleanupProvider(card.kind)!.prNoun}`
          : undefined,
        githubPullRequestLink: workspace && visibleWorkspacePullRequest(workspace),
        githubPullRequestSource: workspace?.quickfix?.githubPullRequestSource,
      };
    });
  });

  function visibleWorkspacePullRequest(workspace: WorkspaceState): GitHubWorkspacePullRequest | undefined {
    const links = workspace.githubPullRequestLinks;
    if (!links?.length || workspace.review?.prKey) return undefined;
    const snapshot = store.isRemoteTransport
      ? null
      : (store.getActiveGitSnapshot(workspace.id) as Parameters<typeof matchesGitHubWorkspacePullRequestCheckout>[1]);
    const root = store.isRemoteTransport
      ? gitUiStore.getActiveRoot(workspace.id) || workspace.activeRootPath || workspace.gitRoots?.[0] || workspace.cwd
      : snapshot?.rootPath;
    const link = links.find((item) => item.rootPath === root);
    if (
      !link ||
      link.requiresVerification ||
      gitHubWorkItemOrigin(githubHosts.value.get(link.connectionId)) !== link.origin
    )
      return undefined;
    const boundConnection =
      workspace.review?.connectionId || workspace.quickfix?.connectionId || workspace.connectionId;
    if (boundConnection && boundConnection !== link.connectionId) return undefined;
    if (store.isRemoteTransport) {
      return store.getGitSummary(workspace.id)?.verifiedGitHubPullRequestRoots?.includes(link.rootPath)
        ? link
        : undefined;
    }
    return matchesGitHubWorkspacePullRequestCheckout(link, snapshot) ? link : undefined;
  }

  // The canonical status dot per workspace — the same `{ state, label,
  // heartbeat }` the tree card draws, from the SAME card mapping and the SAME
  // resolver (V6 review, §"P2 UX — Recent zahazuje kanonický status dot").
  // Recent joins it here and RUNNING gets it as a prop, so there is exactly one
  // place that decides what a workspace's state is.
  //
  // It is deliberately NOT an input to membership, ordering or `lastWorkedAt`:
  // a plain Claude Code session flipping running/done still stays out of the
  // task-only RUNNING section, and only ever changes a pixel-stable overlay.
  const workspaceStatusCues = computed((): Map<string, WorkspaceStatusCue> => {
    const cues = new Map<string, WorkspaceStatusCue>();
    for (const card of workspaceCards.value) {
      // `workspaceCards` is typed with an index signature here, so the four
      // fields the resolver reads are narrowed at the boundary. This is a shape
      // adapter, not a second mapping — every condition still lives in
      // `resolveWorkspaceStatusCue`.
      const cue = resolveWorkspaceStatusCue({
        kind: card.kind === undefined ? undefined : String(card.kind),
        taskState: card.taskState == null ? null : String(card.taskState),
        prStatus: card.prStatus == null ? null : String(card.prStatus),
        agentActivityState: card.agentActivityState == null ? null : String(card.agentActivityState),
        agentActivityLabel: card.agentActivityLabel === undefined ? undefined : String(card.agentActivityLabel),
        programStatus: card.programStatus == null ? null : String(card.programStatus),
      });
      if (cue) cues.set(card.id, cue);
    }
    return cues;
  });

  return { githubHosts, workspaceCards, workspaceStatusCues };
}
