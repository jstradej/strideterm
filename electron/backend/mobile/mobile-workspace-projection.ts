import { assertNever, isReviewProviderId, reviewProviderInfo } from "../../shared/review-providers.js";
import { formatWorkspaceDisplayName } from "../../shared/workspace-display.js";
import { buildWorkspaceTree } from "../../shared/workspace-tree.js";
import type { WorkspaceState } from "../../shared/types/state.js";

export type MobileWorkspaceRow = Record<string, unknown> & { id: string };

interface RuntimeProjectionPayload {
  git?: { workspaces?: Record<string, GitWorkspaceSummary> };
  taskRunner?: Record<string, LiveTaskSummary>;
  attention?: {
    sessions?: Record<string, AttentionSession>;
    byWorkspace?: Record<string, AttentionSummary>;
    byProject?: Record<string, AttentionSummary>;
  };
  azureDevops?: { pullRequests?: Record<string, PullRequestSummary> };
  github?: { pullRequests?: Record<string, PullRequestSummary> };
  gitlab?: { pullRequests?: Record<string, PullRequestSummary> };
  gitea?: { pullRequests?: Record<string, PullRequestSummary> };
}

interface GitWorkspaceSummary {
  available?: boolean;
  branch?: string;
  branchMerged?: boolean;
  dirtyCount?: number;
  lastChangeAt?: string;
}

interface LiveTaskSummary {
  state?: string;
  finishedAt?: number | string | null;
  currentRound?: number;
  maxRounds?: number;
}

interface AttentionSession {
  workspaceId?: string;
  agentLike?: boolean;
  hasUserInput?: boolean;
  activity?: string;
  lastExitCode?: number | null;
}

// Task snapshots can hold epoch milliseconds even though persisted tasks
// declare ISO strings. Never turn a zero sentinel into a 1970 completion.
function finishMillis(value: unknown): number {
  const ms =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value)
        ? Number(value)
        : typeof value === "string"
          ? Date.parse(value)
          : 0;
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 8_640_000_000_000_000 ? ms : 0;
}

interface AttentionSummary {
  count?: number;
  latestAt?: string | null;
}

interface PullRequestSummary {
  pullRequest?: {
    status?: string;
    closedDate?: string;
    mergedAt?: string;
    state?: string;
    closedAt?: string;
    updatedAt?: string;
  };
  checks?: { failedCount?: number; pendingCount?: number; passedCount?: number };
  lastActivityAt?: string;
}

export interface MobileProjectionOptions {
  /**
   * Whether the consumer announced `review-provider-gitlab-v1`. Without it a GitLab review row carries no
   * `reviewProvider`: an older phone would reject (or mislabel) a provider outside the enum it knows. Defaults to
   * false, so a caller that cannot name a device (the profile-shared system channel) never leaks the value.
   */
  supportsGitLabProvider?: boolean;
  supportsGiteaProvider?: boolean;
}

export function projectMobileWorkspaces(
  workspaces: WorkspaceState[],
  runtimePayload: RuntimeProjectionPayload,
  options: MobileProjectionOptions = {},
): MobileWorkspaceRow[] {
  const gitWorkspaces = runtimePayload.git?.workspaces ?? {};
  const taskRunner = runtimePayload.taskRunner ?? {};
  const attention = runtimePayload.attention;
  const attentionActivity = new Map<string, { runningCount: number; doneCount: number }>();
  for (const session of Object.values(attention?.sessions ?? {})) {
    if (
      !session.workspaceId ||
      !session.agentLike ||
      !session.hasUserInput ||
      (session.activity === "done" && (session.lastExitCode ?? 0) !== 0) ||
      (session.activity !== "running" && session.activity !== "done")
    )
      continue;
    const counts = attentionActivity.get(session.workspaceId) ?? { runningCount: 0, doneCount: 0 };
    if (session.activity === "running") counts.runningCount++;
    else counts.doneCount++;
    attentionActivity.set(session.workspaceId, counts);
  }
  const tree = buildWorkspaceTree(workspaces);
  const latestIso = (...values: Array<string | null | undefined>): string | undefined => {
    let latest: string | undefined;
    let latestTime = 0;
    for (const value of values) {
      if (!value) continue;
      const time = Date.parse(value);
      if (Number.isFinite(time) && time > latestTime) {
        latest = value;
        latestTime = time;
      }
    }
    return latest;
  };

  return workspaces.map((workspace) => {
    const workspaceId = workspace.id;
    const task = workspace.task;
    const liveTask = taskRunner[workspaceId];
    const gitSummary = gitWorkspaces[workspaceId];
    const workspaceAttention = attention?.byWorkspace?.[workspaceId] ?? attention?.byProject?.[workspaceId];
    const agentActivity = attentionActivity.get(workspaceId);
    const agentRunningCount = agentActivity?.runningCount ?? 0;
    const agentDoneCount = agentActivity?.doneCount ?? 0;
    const taskState = liveTask?.state || task?.state;
    // Shell redraws can flash "done" without completing a turn, and a worker finishing a round
    // does not complete its task. Only the owning lifecycle can date a completion.
    const lastFinishedAt =
      workspace.kind !== "task"
        ? finishMillis(workspace.lastAgentFinishedAt)
        : taskState === "completed" || taskState === "done"
          ? finishMillis(liveTask?.finishedAt === undefined ? task?.finishedAt : liveTask.finishedAt)
          : 0;
    const agentActivityState = agentRunningCount > 0 ? "running" : agentDoneCount > 0 ? "done" : undefined;
    const review = workspace.review;
    const reviewProvider = review?.provider;
    const reviewCheckoutMode = review?.checkout?.mode;
    const isReviewChild = isReviewProviderId(reviewProvider) && reviewCheckoutMode === "managed-worktree";
    // Registry lookup, never `?? azure`: an unknown provider has no summary.
    const providerInfo = reviewProviderInfo(reviewProvider);
    const providerPullRequests: Record<string, PullRequestSummary> | undefined = providerInfo
      ? runtimePayload[providerInfo.payloadKey]?.pullRequests
      : undefined;
    const reviewSummary = review?.prKey ? providerPullRequests?.[review.prKey] : undefined;
    const reviewPr = reviewSummary?.pullRequest;
    let prStatus: string | undefined;
    let prClosedAt: string | undefined;
    if (isReviewChild && review?.prKey) {
      // `isReviewChild` implies a registered provider, so `providerInfo` is set; an unknown one has no status.
      const statusProvider = providerInfo?.id;
      switch (statusProvider) {
        case undefined:
          break;
        case "azure-devops":
          prStatus = reviewPr?.status === "completed" || reviewPr?.status === "abandoned" ? reviewPr.status : "active";
          if (prStatus !== "active" && reviewPr?.closedDate) prClosedAt = reviewPr.closedDate;
          break;
        case "gitea":
        case "gitlab":
          // GitLab states are `opened | merged | closed | locked`; only merged and closed are terminal.
          // (GitHub's "state !== open" test would wrongly treat every `opened` MR as abandoned.)
          if (reviewPr?.state === "merged" || reviewPr?.mergedAt) {
            prStatus = "completed";
            prClosedAt = reviewPr.mergedAt || reviewPr.closedAt || reviewPr.updatedAt;
          } else if (reviewPr?.state === "closed") {
            prStatus = "abandoned";
            prClosedAt = reviewPr.closedAt || reviewPr.updatedAt;
          } else prStatus = "active";
          break;
        case "github":
          if (reviewPr?.mergedAt) {
            prStatus = "completed";
            prClosedAt = reviewPr.mergedAt;
          } else if (reviewPr && reviewPr.state !== "open") {
            prStatus = "abandoned";
            prClosedAt = reviewPr.closedAt || reviewPr.updatedAt;
          } else prStatus = "active";
          break;
        default:
          assertNever(statusProvider);
      }
    } else if (!isReviewChild && gitSummary?.branchMerged) prStatus = "completed";
    const checks = reviewSummary?.checks;
    const checksState = checks?.failedCount
      ? "failed"
      : checks?.pendingCount
        ? "pending"
        : checks?.passedCount
          ? "passed"
          : undefined;
    const prLastActivityAt = reviewSummary?.lastActivityAt || undefined;
    const attentionLatestAt = workspaceAttention?.latestAt || undefined;
    const gitLastChangeAt = gitSummary?.lastChangeAt || undefined;
    const lastActivityAt = latestIso(isReviewChild ? prLastActivityAt : undefined, attentionLatestAt, gitLastChangeAt);

    return {
      id: workspaceId,
      name: formatWorkspaceDisplayName(workspace) || workspace.name,
      kind: workspace.kind || "terminal",
      ...(workspace.icon ? { icon: workspace.icon } : {}),
      ...(workspace.color ? { color: workspace.color } : {}),
      ...(workspace.starred ? { starred: true } : {}),
      ...(tree.parentOf(workspaceId) ? { parentWorkspaceId: tree.parentOf(workspaceId) } : {}),
      tabCount: workspace.panels?.length ?? 0,
      ...(taskState ? { taskState } : {}),
      ...(lastFinishedAt ? { lastFinishedAt: new Date(lastFinishedAt).toISOString() } : {}),
      ...(workspace.kind === "task"
        ? {
            taskCurrentRound: liveTask?.currentRound ?? task?.currentRound ?? 0,
            taskMaxRounds: liveTask?.maxRounds ?? task?.maxRounds ?? 10,
            ...(task?.createdAt ? { taskCreatedAt: task.createdAt } : {}),
          }
        : {}),
      ...(gitSummary
        ? {
            ...(typeof gitSummary.available === "boolean" ? { gitAvailable: gitSummary.available } : {}),
            ...(typeof gitSummary.branchMerged === "boolean" ? { branchMerged: gitSummary.branchMerged } : {}),
            ...(gitLastChangeAt ? { gitLastChangeAt } : {}),
          }
        : {}),
      ...(reviewProvider &&
      {
        "azure-devops": true,
        github: true,
        gitlab: options.supportsGitLabProvider,
        gitea: options.supportsGiteaProvider,
      }[reviewProvider]
        ? { reviewProvider }
        : {}),
      ...(reviewCheckoutMode ? { reviewCheckoutMode } : {}),
      ...(isReviewChild ? { reviewHasPullRequest: Boolean(review?.pullRequest) } : {}),
      ...(prStatus ? { prStatus } : {}),
      ...(prClosedAt ? { prClosedAt } : {}),
      ...(checksState ? { checksState } : {}),
      ...(prLastActivityAt ? { prLastActivityAt } : {}),
      ...(workspaceAttention?.count ? { attentionCount: workspaceAttention.count } : {}),
      ...(attentionLatestAt ? { attentionLatestAt } : {}),
      ...(agentActivityState ? { agentActivityState } : {}),
      ...(agentRunningCount > 0 ? { agentRunningCount } : {}),
      ...(agentDoneCount > 0 ? { agentDoneCount } : {}),
      ...(lastActivityAt ? { lastActivityAt } : {}),
      ...(gitWorkspaces[workspaceId]?.available
        ? {
            ...(gitWorkspaces[workspaceId].branch ? { branch: gitWorkspaces[workspaceId].branch } : {}),
            ...(typeof gitWorkspaces[workspaceId].dirtyCount === "number"
              ? { dirtyCount: gitWorkspaces[workspaceId].dirtyCount }
              : {}),
          }
        : {}),
      ...(workspace.lastWorkedAt ? { lastWorkedAt: workspace.lastWorkedAt } : {}),
    };
  });
}
