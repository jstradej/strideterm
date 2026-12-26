import { attentionTitle, isFreshAttention, safeColor } from "./helpers.js";
import type { WorkspaceState, GitSnapshot, TerminalProgramStatus } from "../../electron/shared/types/state.js";
import { formatWorkspaceDisplayName } from "../../electron/shared/workspace-display.js";
import { formatRelativeAge } from "./relative-age.js";
import { getParentWorkspaceId } from "../workspace-state.js";
import {
  providerFromWorkspaceKind,
  REVIEW_PROVIDERS,
  reviewProviderInfo,
} from "../../electron/shared/review-providers.js";
import { joinTabTitle, type TabTitleParts } from "../../electron/shared/agent-topic.js";
import type { WorktreeBranchStatus } from "../../electron/shared/unmerged-worktrees.js";

// ---------------------------------------------------------------------------
// Local structural types
// ---------------------------------------------------------------------------

interface AttentionLike {
  tooltip?: string;
  lastActivityAt?: string;
  count?: number;
  alerts?: Array<{ title?: string; kind?: string; exitCode?: number; at?: string }>;
  latestAt?: string;
}

interface ChecksLike {
  failedCount?: number;
  pendingCount?: number;
  passedCount?: number;
}

interface PrStatusInfo {
  status?: string;
  closedDate?: string;
  lastActivityAt?: string | null;
}

interface LiveTask {
  state?: string;
  currentRound?: number;
  maxRounds?: number;
}

interface SessionActivityLike {
  workspaceId?: string;
  panelId?: string;
  activity?: string;
  programStatus?: TerminalProgramStatus;
  agentLike?: boolean;
  hasUserInput?: boolean;
  lastCommandFinishedAt?: number;
  lastExitCode?: number | null;
  tabTitle?: TabTitleParts;
}

interface WorkspaceAgentActivity {
  state: "running" | "done";
  panelTitle: string;
  runningCount: number;
  doneCount: number;
  latestDoneAt: number;
}

/**
 * Trim a task description for a hover tooltip. We want enough text to actually
 * tell two agents apart (one-liner descriptions don't cut it) but not so much
 * that the native title tooltip becomes a wall of text that browsers truncate
 * inconsistently. ~400 chars + ellipsis is a sweet spot.
 */
export function truncateForTooltip(text: string, limit = 400): string {
  const trimmed = (text || "").trim();
  if (trimmed.length <= limit) return trimmed;
  return trimmed.slice(0, limit - 1).trimEnd() + "…";
}

/**
 * Pick the most recent of several ISO timestamps, ignoring missing /
 * unparseable values. Returns null when nothing usable is supplied. Used to
 * collapse a workspace's activity signals (remote PR activity, local session
 * alerts) into a single "last activity" instant.
 */
function mostRecentIso(...isos: Array<string | null | undefined>): string | null {
  let bestTime = 0;
  let bestIso: string | null = null;
  for (const iso of isos) {
    if (!iso) continue;
    const t = Date.parse(iso);
    if (Number.isNaN(t) || t <= bestTime) continue;
    bestTime = t;
    bestIso = iso;
  }
  return bestIso;
}

/** A linked worktree's branch as its card words it. */
export interface CardBranchStatus {
  state: "unmerged" | "empty" | "merged" | "integrated";
  text: string;
  /** "N dirty", like on the repository's card; a narrow sidebar shortens the text before it. */
  uncommitted: string;
  title: string;
  /** The card's summary without the dirty part and a bare branch name, which the status and its tooltip already say. */
  summary: string;
}

function describeBranch(status: WorktreeBranchStatus, dirtyCount: number): Omit<CardBranchStatus, "summary"> | null {
  const { state, branch, baseBranch, commits } = status;
  if (state === "unknown") return null;
  const count = `${commits} ${commits === 1 ? "commit" : "commits"}`;
  const [text, title] =
    state === "unmerged"
      ? [
          `${commits} not in ${baseBranch}`,
          `${count} on ${branch} ${commits === 1 ? "is" : "are"} not in ${baseBranch} yet.`,
        ]
      : state === "empty"
        ? ["No commits yet", `${branch} has no commits of its own yet.`]
        : [
            `In ${baseBranch}`,
            state === "merged"
              ? `${branch} was merged into ${baseBranch}.`
              : `The changes of ${branch} are already in ${baseBranch}.`,
          ];
  if (!dirtyCount) return { state, text, title, uncommitted: "" };
  return {
    state,
    text,
    uncommitted: `${dirtyCount} dirty`,
    title: `${title} ${dirtyCount} uncommitted ${dirtyCount === 1 ? "file" : "files"} in this worktree.`,
  };
}

// ---------------------------------------------------------------------------

function computeDepth(workspace: WorkspaceState, byId: Map<string, WorkspaceState>, seen = new Set<string>()): number {
  const parentId = getParentWorkspaceId(workspace);
  if (parentId && !seen.has(parentId)) {
    const parent = byId.get(parentId);
    if (parent) {
      seen.add(parentId);
      return computeDepth(parent, byId, seen) + 1;
    }
    return workspace.groupId === parentId ? 0 : 1;
  }
  if (reviewProviderInfo(workspace.review?.provider) && workspace.review?.checkout?.mode === "managed-worktree")
    return 1;
  if ((workspace.notes || "").startsWith("Worktree of ")) return 1;
  return 0;
}

export function buildWorkspaceCards({
  workspaces,
  activeWorkspaceId,
  getGitSnapshot,
  getWorkspaceAttention,
  getChecks,
  getPrStatus,
  getBranchStatus,
  taskRunnerSnapshot,
  sessionActivities,
}: {
  workspaces: WorkspaceState[];
  activeWorkspaceId: string;
  getGitSnapshot: (id: string) => GitSnapshot | null | undefined;
  getWorkspaceAttention: (id: string) => AttentionLike | null | undefined;
  getChecks?: ((workspace: WorkspaceState) => ChecksLike | null | undefined) | null;
  getPrStatus?: ((workspace: WorkspaceState) => PrStatusInfo | null | undefined) | null;
  getBranchStatus?: ((workspaceId: string) => WorktreeBranchStatus | null | undefined) | null;
  taskRunnerSnapshot?: Record<string, LiveTask> | null;
  sessionActivities?: Record<string, SessionActivityLike> | null;
}): Array<Record<string, unknown>> {
  const byId = new Map(workspaces.map((w) => [w.id, w]));
  const agentActivityByWorkspace = new Map<string, WorkspaceAgentActivity>();
  const programByWorkspace = new Map<string, TerminalProgramStatus>();
  // A workspace can have many active tabs but only one status dot. A dialog
  // takes precedence over another program's work or completion.
  const rank = { idle: 0, done: 1, working: 2, error: 3, blocked: 4, auth: 4, permission: 4, question: 4 };
  for (const session of Object.values(sessionActivities || {})) {
    if (session?.workspaceId && session.programStatus) {
      const current = programByWorkspace.get(session.workspaceId) ?? "idle";
      if (rank[session.programStatus] > rank[current]) {
        programByWorkspace.set(session.workspaceId, session.programStatus);
      }
      // An explicit idle also ends a shell's otherwise sticky running cue.
      if (session.programStatus !== "working") continue;
    }
    if (!session?.workspaceId || !session.agentLike || !session.hasUserInput) continue;
    if (session.activity !== "running" && session.activity !== "done") continue;
    const workspace = byId.get(session.workspaceId);
    const panelTitle = session.tabTitle
      ? joinTabTitle(session.tabTitle)
      : workspace?.panels?.find((panel) => panel.id === session.panelId)?.title || session.panelId || "Agent";
    const current = agentActivityByWorkspace.get(session.workspaceId);
    if (session.activity === "running") {
      agentActivityByWorkspace.set(session.workspaceId, {
        state: "running",
        panelTitle: current?.state === "running" ? current.panelTitle : panelTitle,
        runningCount: (current?.runningCount || 0) + 1,
        doneCount: current?.doneCount || 0,
        latestDoneAt: current?.latestDoneAt || 0,
      });
    } else {
      const finishedAt = Number(session.lastCommandFinishedAt || 0);
      agentActivityByWorkspace.set(session.workspaceId, {
        state: current?.state === "running" ? "running" : "done",
        panelTitle:
          !current || (current.state !== "running" && finishedAt >= current.latestDoneAt)
            ? panelTitle
            : current.panelTitle,
        runningCount: current?.runningCount || 0,
        doneCount: (current?.doneCount || 0) + 1,
        latestDoneAt: Math.max(current?.latestDoneAt || 0, finishedAt),
      });
    }
  }
  const memberCounts = new Map<string, number>();
  for (const member of workspaces) {
    if (member.kind !== "group" && member.groupId && byId.get(member.groupId)?.kind === "group") {
      memberCounts.set(member.groupId, (memberCounts.get(member.groupId) || 0) + 1);
    }
  }
  // Ctrl+N and the slot numbers count openable workspaces only; a group is never one of them.
  let openableCount = 0;
  return workspaces.map((workspace) => {
    const isGroup = workspace.kind === "group";
    const index = isGroup ? -1 : openableCount++;
    const active = workspace.id === activeWorkspaceId;
    const gitSnapshot = getGitSnapshot(workspace.id);
    const attention = getWorkspaceAttention(workspace.id);
    const attentionTooltip = attention?.tooltip ?? attentionTitle(attention);
    const depth = computeDepth(workspace, byId);
    const isReviewChild =
      !!reviewProviderInfo(workspace.review?.provider) && workspace.review?.checkout?.mode === "managed-worktree";
    const checks = typeof getChecks === "function" ? getChecks(workspace) : null;
    const checksState = checks?.failedCount
      ? "failed"
      : checks?.pendingCount
        ? "pending"
        : checks?.passedCount
          ? "passed"
          : null;
    const prStatusInfo = isReviewChild && typeof getPrStatus === "function" ? getPrStatus(workspace) : null;
    const found = getBranchStatus?.(workspace.id);
    // A status read before a branch switch says nothing about what is checked out now.
    const worktree = found?.linked && (!gitSnapshot?.branch || gitSnapshot.branch === found.branch) ? found : null;
    const uncommitted = gitSnapshot?.available ? gitSnapshot.dirtyCount || 0 : (worktree?.dirtyCount ?? 0);
    const described = worktree && describeBranch(worktree, uncommitted);
    // The status wins over the older `branchMerged` heuristic, which calls a fresh worktree merged once the base moves.
    // Any status, an unknown one too, means the heuristic has no say. Either reading may be the older one, so both must
    // be clean: work that is only in the working tree is not merged.
    const worktreeMerged =
      !isReviewChild &&
      (found
        ? (described?.state === "merged" || described?.state === "integrated") && !uncommitted && !worktree?.dirtyCount
        : gitSnapshot?.branchMerged);
    const prStatus = prStatusInfo?.status || (worktreeMerged ? "completed" : null);
    const reviewProviderLabel = `${reviewProviderInfo(workspace.review?.provider)?.shortLabel ?? "Provider"} review`;
    const inboxProvider = providerFromWorkspaceKind(workspace.kind);
    // A managed checkout with no pull request yet (Quick fix, Fix with agent) is a new branch, not a review. The badge
    // always draws the kind, whatever icon the workspace or its inbox carries.
    const newBranch = isReviewChild && !workspace.review?.pullRequest;
    // A PR card names its repository in the title; a new branch is named after the branch, so the summary carries it.
    const newBranchRepo = newBranch ? workspace.review?.repository?.name || "" : "";
    const workItems = ((workspace as WorkspaceState & { workItems?: unknown[] }).workItems || []) as Array<{
      ref: { provider: "jira"; connectionId: string; issueId: string; issueKey: string };
      summary?: string;
      status?: string;
    }>;
    // A branch started from a Jira issue is named after it, so the card leads with the ticket instead of "New branch".
    const jiraBranch = newBranch && workItems.length > 0;
    const badgeGlyph =
      workspace.kind === "automation"
        ? "automation"
        : isReviewChild
          ? jiraBranch
            ? "jira-branch"
            : newBranch
              ? "new-branch"
              : "review"
          : null;
    const liveTask = taskRunnerSnapshot?.[workspace.id];
    const taskState = liveTask?.state || workspace.task?.state;
    const agentActivity = agentActivityByWorkspace.get(workspace.id);
    // Task workspaces are included on purpose. A finished task does not close
    // its worktree — the user keeps working in it by hand, and a Claude tab
    // they start there is exactly as live as one in a plain workspace. Which
    // of the two signals wins is decided once, in resolveWorkspaceStatusCue().
    const workspaceAgentState = agentActivity?.state || null;
    const programStatus = attention?.count ? null : (programByWorkspace.get(workspace.id) ?? null);
    const taskCurrentRound = liveTask?.currentRound ?? workspace.task?.currentRound ?? 0;
    const taskMaxRounds = liveTask?.maxRounds ?? workspace.task?.maxRounds ?? 10;
    const taskSummary = taskState
      ? `${taskState === "running" ? "Running" : taskState === "evaluating" ? "Evaluating" : taskState === "judge-evaluating" ? "Judge evaluating" : taskState === "refreshing" ? "Refreshing" : taskState === "completed" ? "Completed" : taskState === "failed" ? "Failed" : taskState === "paused" ? "Paused" : "Idle"} \u00B7 R${taskCurrentRound}/${taskMaxRounds}`
      : null;
    const memberCount = memberCounts.get(workspace.id) || 0;
    const summary = isGroup
      ? `${memberCount} workspace${memberCount === 1 ? "" : "s"}`
      : workspace.kind === "task" && taskSummary
        ? taskSummary
        : workspace.kind === "jira-board"
          ? "Jira board"
          : workspace.kind === "jira"
            ? "Jira inbox"
            : workspace.kind === "docker"
              ? "Docker"
              : inboxProvider
                ? `${workspace.cwd || `${REVIEW_PROVIDERS[inboxProvider].shortLabel} inbox`}${workspace.panels?.length ? ` \u00B7 ${workspace.panels.length} review tabs` : ""}`
                : jiraBranch
                  ? gitSnapshot?.dirty
                    ? `${gitSnapshot.dirtyCount} dirty`
                    : `${workspace.panels.length} tabs`
                  : isReviewChild
                    ? `${workspace.review?.pullRequest ? reviewProviderLabel : `New branch${newBranchRepo ? ` \u00B7 ${newBranchRepo}` : ""}`} \u00B7 ${gitSnapshot?.branch || `${workspace.panels.length} tabs`}${gitSnapshot?.dirty ? ` \u00B7 ${gitSnapshot.dirtyCount} dirty` : ""}`
                    : gitSnapshot?.available
                      ? `${gitSnapshot.branch}${gitSnapshot.dirty ? ` \u00B7 ${gitSnapshot.dirtyCount} dirty` : ""}`
                      : `${workspace.panels.length} tabs`;

    // Task-agent-specific affordances: stable "#N" suffix on the display name
    // (via shared helper so Telegram alerts use the same string) and a
    // relative-age chip so two agents on the same parent are visually
    // distinct. Persisted name stays unchanged — these are render-only.
    const isTask = workspace.kind === "task";
    const displayName = formatWorkspaceDisplayName(workspace);
    const relativeAge = isTask ? formatRelativeAge(workspace.task?.createdAt) : "";
    const taskDescription = isTask ? truncateForTooltip(workspace.task?.description || "") : "";

    const cleanSummary = summary
      .split(" \u00B7 ")
      .filter((part) => !/^\d+ dirty$/.test(part))
      .join(" \u00B7 ");
    const branchStatus: CardBranchStatus | null = described
      ? { ...described, summary: cleanSummary === worktree?.branch ? "" : cleanSummary }
      : null;

    const baseTitle = attention?.count ? attentionTooltip : displayName;
    const mergeOrPrSegment = worktreeMerged
      ? "\nBranch merged"
      : prStatus && prStatus !== "active"
        ? `\nPR ${prStatus}${prStatusInfo?.closedDate ? ` · ${new Date(prStatusInfo.closedDate).toLocaleDateString()}` : ""}`
        : "";
    const taskTooltipSegment = taskDescription ? `\n\n${taskDescription}` : "";
    const shortcutSegment = !isGroup && index < 9 ? ` (Ctrl+${index + 1})` : "";

    // "Last activity" = the most recent thing that happened on this workspace,
    // whichever signal it came from: remote PR activity (commit / comment /
    // creation, folded into the PR summary's lastActivityAt), a local session
    // alert (attention.latestAt), or the last local write (gitSnapshot's
    // lastChangeAt — newest of the last commit/checkout and any uncommitted
    // working-tree edit). The git log's own dates are --date=relative and not
    // parseable, which is why lastChangeAt is computed separately.
    const lastActivityAt = mostRecentIso(
      prStatusInfo?.lastActivityAt,
      attention?.lastActivityAt,
      attention?.latestAt,
      gitSnapshot?.lastChangeAt,
    );
    const lastActivity = formatRelativeAge(lastActivityAt);
    let lastActivityTitle = "";
    if (lastActivityAt) {
      try {
        lastActivityTitle = `Last activity: ${new Date(lastActivityAt).toLocaleString()}`;
      } catch {
        lastActivityTitle = `Last activity: ${lastActivity}`;
      }
    }
    const lastActivitySegment = lastActivityTitle ? `\n${lastActivityTitle}` : "";

    return {
      id: workspace.id,
      index: isGroup ? "" : index + 1,
      isGroup,
      memberCount,
      icon: workspace.icon,
      badgeGlyph,
      newBranch,
      worktree: !!worktree,
      branchStatus,
      name: displayName,
      active,
      color: safeColor(workspace.color),
      summary,
      title: `${baseTitle}${mergeOrPrSegment}${lastActivitySegment}${taskTooltipSegment}${shortcutSegment}`,
      attentionCount: attention?.count || 0,
      attentionFresh: isFreshAttention(attention),
      attentionTooltip,
      kind: workspace.kind || "terminal",
      workItems,
      githubWorkItems: workspace.githubWorkItems,
      inlineWorkItems: jiraBranch,
      gitAvailable: !!gitSnapshot?.available,
      depth,
      checksState,
      isolated: workspace.sandboxEnabled === true,
      prStatus,
      taskState: taskState || null,
      agentActivityState: workspaceAgentState,
      programStatus,
      agentActivityLabel:
        workspaceAgentState === "running"
          ? (agentActivity?.runningCount || 0) > 1
            ? `${agentActivity?.runningCount} agents are working`
            : `${agentActivity?.panelTitle || "Agent"} is working`
          : workspaceAgentState === "done"
            ? (agentActivity?.doneCount || 0) > 1
              ? `${agentActivity?.doneCount} agents finished`
              : `${agentActivity?.panelTitle || "Agent"} finished`
            : "",
      starred: Boolean(workspace.starred),
      relativeAge,
      lastActivity,
      lastActivityTitle,
    };
  });
}
