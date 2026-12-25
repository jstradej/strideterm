import { getWorkspaceTabs, getWorkspacePanelByViewId, tabSessionId } from "../app/selectors.js";
import { jiraViewIdFromTab, jiraViewTabId } from "../app/jira-view-tabs.js";
import type {
  JiraWorkspaceViewInput,
  JiraWorkspaceViewsState,
} from "../../electron/shared/types/jira-workspace-views.js";
import { LAYOUTS } from "../app/layout-geometry.js";
import { cloneWorkspace } from "../workspace-state.js";
import {
  isProviderInboxKind,
  REVIEW_PROVIDER_IDS,
  REVIEW_PROVIDERS,
  reviewProviderInfo,
  type ReviewProviderId,
} from "../../electron/shared/review-providers.js";
import {
  isContainerRunning,
  isGitViewId,
  isDockerViewId,
  isReviewProviderViewId,
  isJiraViewId,
  isReviewViewId,
  isFilesViewId,
  isBrowserViewId,
  isTaskDashboardViewId,
} from "../app/helpers.js";
import type { Ref, ShallowRef, ComputedRef } from "vue";
import type { StatePayload } from "../../electron/shared/types/state.js";
import { formatWorkspaceDisplayName } from "../../electron/shared/workspace-display.js";
import { isCompanionPrimaryViewId } from "../../electron/shared/companion-primary.js";
import type { Transport, CallableTransport } from "../transport.js";
import { APP_CONFIG } from "../../config/app-config.js";
import { userFacingMessage } from "../lib/error-message.js";
import {
  azureClosedPrCleanupFinishedSchema,
  type AzureClosedPrCleanupFinished,
} from "../../electron/shared/azure-closed-pr-cleanup-events.js";
import {
  closedPrCleanupFinishedSchema,
  type ClosedPrCleanupFinished,
} from "../../electron/shared/closed-pr-cleanup-events.js";
import {
  isGitHubDevelopmentOperation,
  OPERATION_KIND_TASK_PROVISION,
  OPERATION_KIND_AUTOMATION_PROVISION,
  operationFinishedSchema,
  type OperationFinished,
} from "../../electron/shared/operation-events.js";
import { reviewPrActionOutcomeSchema } from "../../electron/shared/review-pr-actions.js";
import { OPERATION_KIND_PIPELINE_AGENT, pipelineRunRelativeDir } from "../../electron/shared/pipeline-agent.js";
import { OPERATION_KIND_JIRA_DEVELOPMENT } from "../../electron/shared/jira-development.js";
import { OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS } from "../../electron/shared/github-issue-attachments.js";
import { OPERATION_KIND_AGENT_HANDOFF, type AgentHandoffOutcome } from "../../electron/shared/agent-handoff.js";
import { describeAgentHandoff } from "../lib/agent-handoff-text.js";
import { useAgentHandoffStore } from "./agent-handoffs.js";
import { isMobileNotificationClient, useNotificationStore } from "./notifications.js";
import { fireNotificationAlert } from "../composables/useNotificationSound.js";
import { automationAgentChangeSchema } from "../../electron/shared/automation-agent-change.js";
import {
  automationRunFinishedSchema,
  type AutomationRunFinished,
} from "../../electron/shared/automation-events-channel.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

/** Display label of a review provider id; an unknown id is shown verbatim, never as Azure. */
function providerLabel(provider: unknown): string {
  return reviewProviderInfo(provider)?.label ?? String(provider || "review provider");
}

/** Note the backend writes on a review workspace (`<provider label> review workspace for …`). */
const REVIEW_WORKSPACE_NOTE_RE = new RegExp(
  `^(${REVIEW_PROVIDER_IDS.map((id) => REVIEW_PROVIDERS[id].label).join("|")}) review workspace for `,
);

const viewIdHelpers = {
  isGitViewId,
  isDockerViewId,
  isReviewViewId,
  isFilesViewId,
  isBrowserViewId,
  isTaskDashboardViewId,
};

interface SplitGroup {
  layout: string;
  viewIds: string[];
}

interface WorkspaceTab {
  id: string;
  sessionId?: string;
  type: string;
  title: string;
  status: string;
  tone: string;
}

interface WorkspaceActionsCtx {
  payload: ShallowRef<StatePayload | null>;
  activeViewId: Ref<string | null>;
  activeSessionId: Ref<string | null>;
  myActiveWorkspaceId: ComputedRef<string>;
  myActiveProfileId: ComputedRef<string | null>;
  activateWorkspaceInGrid: (workspaceId: string) => Promise<void>;
  splitGroup: Ref<SplitGroup | null>;
  hiddenViewIds: Ref<Set<string>>;
  workspaceTabs: ComputedRef<WorkspaceTab[]>;
  overlay: Ref<string | null>;
  overlayProps: Ref<Record<string, unknown>>;
  optimisticallyDeletedIds: Ref<Set<string>>;
  isGridVisible: ComputedRef<boolean>;
  /** Wrapper exposed by the store that pre-empts active-cell truncation
   *  before forwarding to the IPC. Use this rather than the raw transport
   *  setGridLayout — see store.setGridLayout for why. */
  setGridLayout: (layout: string) => Promise<void>;
  /** Wrapper that boots the workspace grid with the active workspace in
   *  slot 0 (or honours the supplied preset). Used by pickLayout when the
   *  picker was opened in `mode: "grid"` from a non-grid context. */
  enableWorkspaceGrid: (layout: string, preset?: { workspaceIds: (string | null)[] }) => Promise<void>;
  /** Which entry-point opened the layout picker. Drives pickLayout dispatch:
   *   "grid"  — always operate on the multi-workspace grid;
   *   "split" — always operate on the active workspace's tab-split;
   *   "auto"  — legacy: tab-split unless the grid is already visible. */
  layoutPickerMode: Ref<"grid" | "split" | "auto">;
  getApi: () => Transport;
  /** Adopt a payload returned by an API call. Re-scopes `payload.workspace`
   *  (always the DESKTOP's active workspace as the backend builds it) to this
   *  viewer's own workspace — see store.adoptPayload. Never assign an API
   *  response to `ctx.payload.value` directly: on a remote/mobile client that
   *  jumps the tab strip and pane to whatever the desktop has open. */
  adoptPayload: (payload: StatePayload) => void;
  withSuppressedBroadcast: (fn: () => Promise<void>) => Promise<void>;
}

/**
 * Which summary category a skip reason (worded by runtime.ts
 * cleanupAzureClosedPullRequests) belongs to. "Could not inspect" comes before
 * the local-work wording because "Could not inspect the checkout for nested
 * worktrees" is not local work.
 */
function azureCleanupSkipCategory(reason: string, provider: ReviewProviderId): string {
  const r = reason.toLowerCase();
  const { prNounShort: noun, label } = REVIEW_PROVIDERS[provider];
  if (r.includes("external or unmanaged checkout")) return "external or unmanaged checkouts";
  if (r.includes("pull request details")) return `workspaces with incomplete ${noun} details`;
  if (r.includes("during cleanup")) return "workspaces changed during cleanup";
  if (r.includes("still active")) return `active ${noun}s`;
  if (r.includes("status could not be verified") || r.includes("status is not closed"))
    return `unverified ${noun} statuses`;
  if (r.includes("could not inspect")) return "checkouts that could not be inspected";
  if (
    r.includes("uncommitted changes") ||
    r.includes("not on the remote") ||
    r.includes("nested worktrees") ||
    r.includes("is used by workspace")
  )
    return "checkouts with local work";
  if (r.includes("no longer exists")) return `${noun}s no longer on ${label}`;
  if (r.includes("missing or unsafe") || r.includes("not a pr child")) return "missing or unsafe checkouts";
  return "other reasons";
}

/**
 * Closed-PR cleanup runs this client has already been told about, newest last.
 * Per client (browser storage), bounded, and separate from the notification
 * history on purpose: removing an entry or clearing all must not make the
 * payload's replayed last run look new again after a reload.
 */
const NOTIFIED_OPERATIONS_KEY = "strideterm-operations-notified-ids";
const NOTIFIED_OPERATIONS_MAX = 200;

function loadNotifiedOperationIds(): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(NOTIFIED_OPERATIONS_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function rememberNotifiedOperation(operationId: string): void {
  try {
    const ids = [...loadNotifiedOperationIds().filter((id) => id !== operationId), operationId];
    window.localStorage.setItem(NOTIFIED_OPERATIONS_KEY, JSON.stringify(ids.slice(-NOTIFIED_OPERATIONS_MAX)));
  } catch {
    // Storage unavailable: this renderer's in-memory set still holds for its lifetime.
  }
}

/** Title and body of a finished operation's Notification Center entry. */
function githubAttachmentProblems(operation: Extract<OperationFinished, { result: unknown }>) {
  const files = Array.isArray(operation.result.files) ? (operation.result.files as Array<{ state?: string }>) : [];
  return {
    failed: files.filter((file) => file.state === "failed").length,
    uncertain: files.filter((file) => file.state === "uncertain").length,
  };
}

function describeOperationFinished(operation: OperationFinished): { title: string; body: string; failed: boolean } {
  if (operation.kind === OPERATION_KIND_AGENT_HANDOFF) {
    if ("error" in operation) return { title: "Handoff failed", body: operation.error.message, failed: true };
    return { ...describeAgentHandoff(operation.result as unknown as AgentHandoffOutcome), failed: false };
  }
  if (operation.kind === OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS) {
    if ("error" in operation)
      return { title: "Attachments could not be uploaded", body: operation.error.message, failed: true };
    const files = githubAttachmentProblems(operation);
    const where = `${String(operation.result.repository || "the issue")}#${String(operation.result.issueNumber || "")}`;
    return {
      title: "Some attachments were not uploaded",
      body: `${files.failed ? `${files.failed} failed. ` : ""}${files.uncertain ? `${files.uncertain} may already be on ${where}: check the issue before retrying.` : `See ${where}.`}`,
      failed: true,
    };
  }
  if (operation.kind === OPERATION_KIND_AUTOMATION_PROVISION) {
    if ("error" in operation)
      return { title: "Automation could not be created", body: operation.error.message, failed: true };
    const name = String(operation.result.name || "Automation");
    return {
      title: "Automation created",
      body: `${name} is ready. The first run may ask you to trust its new checkout.`,
      failed: false,
    };
  }
  if (operation.kind === OPERATION_KIND_TASK_PROVISION) {
    if ("error" in operation) {
      return { title: "Task agents could not be started", body: operation.error.message, failed: true };
    }
    const name = String(operation.result.name || "").trim();
    const awaiting = Array.isArray(operation.result.awaitingUserInTerminal)
      ? (operation.result.awaitingUserInTerminal as unknown[]).filter((role) => role === "worker" || role === "judge")
      : [];
    const lines = [
      name ? `Worker and Judge were started for "${name}".` : "Worker and Judge were started.",
      "This does not mean the implementation is done.",
    ];
    if (awaiting.length) {
      const panels = awaiting.map((role) => (role === "worker" ? "Worker" : "Judge")).join(" and ");
      lines.push(
        `Confirm the trust dialog in the ${panels} terminal${awaiting.length === 1 ? "" : "s"} to let it continue.`,
      );
    }
    return { title: "Task agents started", body: lines.join("\n"), failed: false };
  }
  if (operation.kind === "review.start") {
    if ("error" in operation) {
      return { title: "Review agent could not be started", body: operation.error.message, failed: true };
    }
    const provider = providerLabel(operation.result.provider);
    const number = operation.result.pullRequestNumber ? ` #${String(operation.result.pullRequestNumber)}` : "";
    const agent = String(operation.result.agent || "The review agent");
    return {
      title: "Review agent started",
      body: `${agent} started a basic review of ${provider}${number}. The review is still in progress.`,
      failed: false,
    };
  }
  if (operation.kind === OPERATION_KIND_PIPELINE_AGENT) {
    if ("error" in operation) {
      return { title: "Pipeline agent could not be started", body: operation.error.message, failed: true };
    }
    const run =
      `${String(operation.result.pipelineName || "the pipeline")} ${String(operation.result.buildNumber || "")}`.trim();
    const agent = String(operation.result.agentName || "The agent");
    const where =
      operation.result.checkout === "worktree"
        ? "a checkout of the commit the run built"
        : "a scratchpad (the run's repository is not in Azure Repos)";
    const buildId = Number(operation.result.buildId);
    const filesAt =
      Number.isInteger(buildId) && buildId > 0
        ? ` Its BRIEF.md and step logs are in ${pipelineRunRelativeDir(buildId)}.`
        : "";
    return {
      title: "Pipeline agent started",
      body: `${agent} is looking at ${run} in ${where}, with the run's logs and a summary of its errors.${filesAt}`,
      failed: false,
    };
  }
  if (operation.kind === OPERATION_KIND_JIRA_DEVELOPMENT) {
    if ("error" in operation) {
      return { title: "Development could not be started", body: operation.error.message, failed: true };
    }
    const issueKey = String(operation.result.issueKey || "the Jira issue");
    const filesDir = String(operation.result.filesDir || "");
    const count = (value: unknown, word: string) => {
      const n = Number(value) || 0;
      return `${n} ${word}${n === 1 ? "" : "s"}`;
    };
    const copied = filesDir
      ? ` ${issueKey} with ${count(operation.result.comments, "comment")} and ${count(operation.result.attachments, "attachment")} is in ${filesDir}.`
      : "";
    return operation.result.launched
      ? {
          title: `Development started · ${issueKey}`,
          body: `${String(operation.result.agentName || "The agent")} is working on ${issueKey} in its branch workspace.${copied}`,
          failed: false,
        }
      : {
          title: `Branch ready · ${issueKey}`,
          body: `The branch workspace for ${issueKey} is ready.${copied}`,
          failed: false,
        };
  }
  if (operation.kind === "review-agent.prepare") {
    if ("error" in operation) {
      return { title: "Agent setup terminal could not be prepared", body: operation.error.message, failed: true };
    }
    const agent = String(operation.result.agentName || "The agent");
    return {
      title: "Agent setup terminal ready",
      body: `${agent} is ready in the review repository. Confirm any trust prompt in its terminal.`,
      failed: false,
    };
  }
  if (operation.kind === "review-pr-action") {
    if ("error" in operation) {
      return {
        title: "Pull request action outcome is uncertain",
        body: `${operation.error.message}\nCheck the pull request's current status before retrying; the provider may have applied the action.`,
        failed: true,
      };
    }
    const parsed = reviewPrActionOutcomeSchema.safeParse(operation.result);
    if (parsed.success) {
      const outcome = parsed.data;
      const provider = providerLabel(outcome.provider);
      const pr = `${provider} pull request ${outcome.prKey}`;
      if (outcome.status === "stale") {
        return {
          title: "Pull request changed before the action ran",
          body: `${pr}: ${outcome.message}\nNo action was applied. Review the fresh proposal and approve it separately.`,
          failed: false,
        };
      }
      const warning = "warning" in outcome && outcome.warning ? `\n\nWarning: ${outcome.warning}` : "";
      if (outcome.status === "failed") {
        return {
          title: `Pull request action failed · ${provider}`,
          body: `${pr}: ${outcome.message}${warning}`,
          failed: true,
        };
      }
      if (outcome.status === "queued") {
        return {
          title: `Pull request completion queued · ${provider}`,
          body: `${pr}: ${outcome.message}${warning}\nProvider policies determine when completion can proceed.`,
          failed: Boolean(warning),
        };
      }
      if (outcome.status === "accepted") {
        return {
          title: `Pull request action accepted · ${provider}`,
          body: `${pr}: ${outcome.message}\nThe resulting state is not confirmed; check the pull request before retrying.${warning}`,
          failed: Boolean(warning),
        };
      }
      if (outcome.status !== "completed") {
        return {
          title: `Pull request action status · ${provider}`,
          body: `${pr}: ${outcome.message}${warning}`,
          failed: true,
        };
      }
      return {
        title: `${operationActionLabel(outcome.action)} · ${provider}`,
        body: `${pr}: ${outcome.message}${warning}`,
        failed: Boolean(warning),
      };
    }
  }
  if (isGitHubDevelopmentOperation(operation.kind)) {
    if ("error" in operation) {
      return {
        title: operation.workspaceId ? "GitHub workspace is ready with an error" : "GitHub workspace creation failed",
        body: operation.error.message,
        failed: true,
      };
    }
    return {
      title: "GitHub development workspace ready",
      body: "Open the workspace to continue development.",
      failed: false,
    };
  }
  if (operation.kind === "github-pr-create") {
    return "error" in operation
      ? { title: "GitHub pull request creation failed", body: operation.error.message, failed: true }
      : {
          title: "GitHub pull request created",
          body: `PR #${String(operation.result.pullRequestNumber || "")}`,
          failed: false,
        };
  }
  if (operation.kind.startsWith("git.")) {
    const action = operation.kind.slice("git.".length).replace(/-/g, " ");
    const label = action.charAt(0).toUpperCase() + action.slice(1);
    if ("error" in operation) {
      return { title: `Git ${label} failed`, body: operation.error.message, failed: true };
    }
    const summary = String(operation.result.summary || `Git ${action} completed.`);
    const warnings = Array.isArray(operation.result.warnings)
      ? operation.result.warnings.map((warning) => String(warning)).filter(Boolean)
      : [];
    return {
      title: `Git ${label} completed`,
      body: [summary, ...(warnings.length ? [`Warnings:\n${warnings.join("\n")}`] : [])].join("\n\n"),
      failed: operation.result.ok === false,
    };
  }
  if ("error" in operation) return { title: "Operation failed", body: operation.error.message, failed: true };
  return { title: "Operation finished", body: operation.kind, failed: false };
}

function operationActionLabel(action: string): string {
  const labels: Record<string, string> = {
    approve: "Pull request approved",
    request_review: "Review requested",
    rerequest_review: "Review requested again",
    complete: "Pull request completed",
    enable_auto_complete: "Auto-complete enabled",
    disable_auto_complete: "Auto-complete disabled",
    merge: "Pull request merged",
    enable_auto_merge: "Auto-merge enabled",
    disable_auto_merge: "Auto-merge disabled",
    set_draft: "Pull request marked as draft",
    set_ready: "Pull request marked ready",
    abandon: "Pull request abandoned",
    reactivate: "Pull request reactivated",
    close: "Pull request closed",
    reopen: "Pull request reopened",
  };
  return labels[action] || "Pull request action finished";
}

const NOTIFIED_AZURE_CLEANUP_RUNS_KEY = "strideterm-azure-closed-pr-cleanup-notified-runs";
const NOTIFIED_AZURE_CLEANUP_RUNS_MAX = 100;

function loadNotifiedAzureCleanupRunIds(): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(NOTIFIED_AZURE_CLEANUP_RUNS_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function rememberNotifiedAzureCleanupRun(runId: string): void {
  try {
    // Re-read rather than keep a copy: another window of this client may have written since.
    const ids = [...loadNotifiedAzureCleanupRunIds().filter((id) => id !== runId), runId];
    window.localStorage.setItem(
      NOTIFIED_AZURE_CLEANUP_RUNS_KEY,
      JSON.stringify(ids.slice(-NOTIFIED_AZURE_CLEANUP_RUNS_MAX)),
    );
  } catch {
    // Storage unavailable: this renderer's in-memory set still holds for its lifetime.
  }
}

/** Title and body of a finished run's Notification Center entry. `failed`: any error at all. */
function describeAzureClosedPrCleanupRun(run: ClosedPrCleanupFinished): {
  title: string;
  body: string;
  failed: boolean;
} {
  // "PR" for Azure DevOps and GitHub, "MR" for GitLab: the registry word, never a provider ternary.
  const noun = REVIEW_PROVIDERS[run.provider].prNounShort;
  if ("error" in run) {
    return {
      title: `Closed ${noun} cleanup stopped unexpectedly`,
      body: `${run.error}\nWorkspaces deleted before it stopped stay deleted; run the cleanup again to process the rest.`,
      failed: true,
    };
  }
  const result = run.result;
  const skippedCount = result.skipped.length;
  const skipCategories = new Map<string, number>();
  for (const entry of result.skipped) {
    const category = azureCleanupSkipCategory(entry.reason, run.provider);
    skipCategories.set(category, (skipCategories.get(category) || 0) + 1);
  }
  const skipSummary = [...skipCategories].map(([category, count]) => `${count} ${category}`).join(", ");
  const errorLines = result.errors.map((entry) => `${entry.name || entry.workspaceId}: ${entry.error}`);
  const body = [
    `Deleted ${result.deleted} closed ${noun} workspace${result.deleted === 1 ? "" : "s"}.`,
    `Skipped ${skippedCount} workspace${skippedCount === 1 ? "" : "s"}${skipSummary ? `: ${skipSummary}` : ""}.`,
    ...(errorLines.length ? [`Errors (${errorLines.length}):`, ...errorLines.map((line) => `• ${line}`)] : []),
  ].join("\n");
  return errorLines.length
    ? { title: `Closed ${noun} cleanup finished with errors`, body, failed: true }
    : { title: `Closed ${noun} cleanup finished`, body, failed: false };
}

/**
 * Factory for workspace-management actions (CRUD, tabs, layout, panels).
 *
 * @param ctx  Shared refs and helpers injected by the app store.
 *   payload, activeViewId, activeSessionId, splitGroup, hiddenViewIds,
 *   workspaceTabs, getApi, adoptPayload, withSuppressedBroadcast
 */
export function createWorkspaceActions(ctx: WorkspaceActionsCtx) {
  /** Backend state, not a local flag: a cleanup started from the phone spins on the desktop too. */
  function isAzureClosedPrCleanupBusy(workspaceId: string): boolean {
    return !!ctx.payload.value?.azureClosedPrCleanup?.parentWorkspaceIds?.includes(workspaceId);
  }

  /**
   * Starts the cleanup of a provider inbox workspace (the backend picks the provider from the parent's kind);
   * the summary arrives later as `closed-pr-cleanup:finished`. The name stays for the Azure-era callers.
   */
  async function cleanupAzureClosedPullRequests(parentWorkspaceId: string) {
    if (isAzureClosedPrCleanupBusy(parentWorkspaceId)) {
      throw new Error("Closed pull request cleanup is already running for this workspace.");
    }
    return (ctx.getApi() as CallableTransport).cleanupAzureClosedPullRequests(parentWorkspaceId);
  }

  /**
   * Runs this renderer has already handled. The in-memory line of defence
   * (every broadcast carries `lastRuns` again); the stored list below is the
   * one that survives a reload, a new window and the user removing the entry.
   */
  const reportedAzureCleanupRunIds = new Set<string>();

  /**
   * One finished cleanup run → at most one Notification Center entry per client,
   * whether it came live (`azure:closed-pr-cleanup:finished`) or later as the
   * parent's last run in the payload (a phone that was locked, a client that
   * reconnected). Shown by every client viewing the parent's profile: the phone
   * that started it may be gone, and the desktop did not ask. The backend has
   * already logged every per-PR error and any unexpected failure to
   * strideterm.log.
   *
   * `late` marks the payload path. The payload replays the last run on every
   * load for as long as the desktop keeps it, so a late delivery checks the
   * stored list of runs this client was already told about: the notification
   * history alone cannot say, because the user may have removed the entry. A
   * live event skips that check — it is news to every window open at the time,
   * the same as any other arrival.
   */
  function reportAzureClosedPrCleanupFinished(
    raw: AzureClosedPrCleanupFinished | ClosedPrCleanupFinished,
    { late = false } = {},
  ): void {
    // An Azure run arrives on both channels (and as a legacy payload run without `provider`): one runId, one entry.
    const run: ClosedPrCleanupFinished = "provider" in raw ? raw : { ...raw, provider: "azure-devops" };
    if (reportedAzureCleanupRunIds.has(run.runId)) return;
    // Not marked as reported: a window on another profile reports it once the
    // user switches to the run's profile.
    if (run.profileId !== ctx.myActiveProfileId.value) return;
    reportedAzureCleanupRunIds.add(run.runId);
    if (late && loadNotifiedAzureCleanupRunIds().includes(run.runId)) return;
    rememberNotifiedAzureCleanupRun(run.runId);
    const notifications = useNotificationStore();
    const { title, body, failed } = describeAzureClosedPrCleanupRun(run);
    const urgency = failed ? "urgent" : "normal";
    const parent = ctx.payload.value?.appState?.workspaces?.find((ws) => ws.id === run.parentWorkspaceId);
    const info = REVIEW_PROVIDERS[run.provider];
    const sourceAlertId = `azure-closed-pr-cleanup:${run.runId}`;
    const { event: entry, inserted } = notifications.addAlertEvent({
      title,
      body,
      kind: failed ? "error" : "completed",
      tier: 2,
      urgency,
      workspaceId: run.parentWorkspaceId,
      workspaceName: parent?.name || info.label,
      category: "azure-cleanup",
      meta: { profileId: run.profileId, runId: run.runId },
      sourceAlertId,
      occurredAt: run.finishedAt,
    });
    // Already in this history (a reload, the live event before this payload):
    // nothing new to show or sound.
    if (!inserted || (late && isMobileNotificationClient())) return;
    // The entry's own arrival toast — the same thing the dock shows, not a second message.
    if (!notifications.pinned) notifications.pushToast({ ...entry, category: "azure-cleanup" });
    fireNotificationAlert(entry.title, entry.body, {
      tier: 2,
      urgency,
      sessionKey: `azure-closed-pr-cleanup:${run.parentWorkspaceId}`,
      dedupeKey: sourceAlertId,
    });
  }

  /** The runs a payload carries (`azureClosedPrCleanup.lastRuns`), each reported at most once. */
  function reportAzureClosedPrCleanupRuns(runs: unknown): void {
    if (!Array.isArray(runs)) return;
    for (const run of runs) {
      // A GitLab run carries its provider; an Azure run is the legacy shape without one.
      const parsed = closedPrCleanupFinishedSchema.safeParse(run);
      if (parsed.success) {
        reportAzureClosedPrCleanupFinished(parsed.data, { late: true });
        continue;
      }
      const legacy = azureClosedPrCleanupFinishedSchema.safeParse(run);
      if (legacy.success) reportAzureClosedPrCleanupFinished(legacy.data, { late: true });
    }
  }

  const reportedOperationIds = new Set<string>();
  const recentReviewAgentPreparationResults = new Map<string, OperationFinished>();
  const deliveredReviewAgentPreparationIds = new Set<string>();
  const reviewAgentPreparationListeners = new Set<(operation: OperationFinished) => void>();

  function subscribeReviewAgentPreparation(listener: (operation: OperationFinished) => void): () => void {
    reviewAgentPreparationListeners.add(listener);
    return () => reviewAgentPreparationListeners.delete(listener);
  }

  function getReviewAgentPreparationResult(operationId: string): OperationFinished | undefined {
    return (
      recentReviewAgentPreparationResults.get(operationId) ??
      ctx.payload.value?.operations?.lastResults?.find(
        (result) => result.operationId === operationId && result.kind === "review-agent.prepare",
      )
    );
  }

  /**
   * One finished long-running operation → at most one Notification Center entry
   * per client, live or from the payload's `operations.lastResults`. Only the
   * profile on screen reports; a setup terminal is activated only while the
   * requesting window still displays the profile that started it.
   */
  function reportOperationFinished(operation: OperationFinished, { late = false } = {}): void {
    // The handoff dialog follows the run whichever profile is on screen.
    if (operation.kind === OPERATION_KIND_AGENT_HANDOFF) {
      useAgentHandoffStore().finished[operation.operationId] = operation;
    }
    if (
      (operation.kind === "review-pr-inspect" || operation.kind === "review-pr-action-proposal") &&
      !("error" in operation)
    ) {
      return;
    }
    // The upload form shows its own per-file results; only a problem is worth a notification.
    if (
      operation.kind === OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS &&
      !("error" in operation) &&
      !githubAttachmentProblems(operation).failed &&
      !githubAttachmentProblems(operation).uncertain
    )
      return;
    if (operation.kind === "review-agent.prepare") {
      recentReviewAgentPreparationResults.set(operation.operationId, operation);
      while (recentReviewAgentPreparationResults.size > 100) {
        const oldest = recentReviewAgentPreparationResults.keys().next().value;
        if (!oldest) break;
        recentReviewAgentPreparationResults.delete(oldest);
      }
      if (
        operation.profileId === ctx.myActiveProfileId.value &&
        !deliveredReviewAgentPreparationIds.has(operation.operationId)
      ) {
        deliveredReviewAgentPreparationIds.add(operation.operationId);
        while (deliveredReviewAgentPreparationIds.size > 100) {
          const oldest = deliveredReviewAgentPreparationIds.values().next().value;
          if (!oldest) break;
          deliveredReviewAgentPreparationIds.delete(oldest);
        }
        for (const listener of reviewAgentPreparationListeners) listener(operation);
      }
      return;
    }
    const reportId = isGitHubDevelopmentOperation(operation.kind)
      ? `${operation.operationId}:${operation.finishedAt}:${"error" in operation ? "failed" : "ready"}`
      : operation.operationId;
    if (reportedOperationIds.has(reportId)) return;
    if (operation.profileId !== ctx.myActiveProfileId.value) return;
    reportedOperationIds.add(reportId);
    if (late && loadNotifiedOperationIds().includes(reportId)) return;
    rememberNotifiedOperation(reportId);
    const notifications = useNotificationStore();
    const { title, body, failed } = describeOperationFinished(operation);
    const urgency = failed ? "urgent" : "normal";
    // A handoff leads to the tab that carries on, else to the tab it started from.
    const handoffTab = operation.kind === OPERATION_KIND_AGENT_HANDOFF ? handoffSessionId(operation) : "";
    const workspaceId = handoffTab ? handoffTab.split(":")[0]! : operation.workspaceId || "";
    const workspace = workspaceId
      ? ctx.payload.value?.appState?.workspaces?.find((ws) => ws.id === workspaceId)
      : undefined;
    const sourceAlertId = `operation:${reportId}`;
    const { event: entry, inserted } = notifications.addAlertEvent({
      title,
      body,
      kind: failed ? "error" : "completed",
      tier: 2,
      urgency,
      workspaceId,
      workspaceName: workspace?.name || "strIDEterm",
      // A thread of its own: the tab's terminal alerts must not overwrite this entry, nor it them.
      ...(handoffTab ? { viewId: handoffTab, threadKey: operation.operationId, tabName: "Agent handoff" } : {}),
      category: "operation",
      meta: { profileId: operation.profileId, operationId: operation.operationId },
      sourceAlertId,
      occurredAt: operation.finishedAt,
    });
    if (!inserted || (late && isMobileNotificationClient())) return;
    if (!notifications.pinned) notifications.pushToast({ ...entry, category: "operation" });
    fireNotificationAlert(entry.title, entry.body, {
      tier: 2,
      urgency,
      sessionKey: sourceAlertId,
      dedupeKey: sourceAlertId,
    });
  }

  function handoffSessionId(operation: OperationFinished): string {
    if ("result" in operation) {
      const outcome = operation.result as unknown as Partial<AgentHandoffOutcome>;
      return outcome.targetSessionId || outcome.sourceSessionId || "";
    }
    const run = Object.values(useAgentHandoffStore().runs).find((item) => item.operationId === operation.operationId);
    return run?.input.sessionId || "";
  }

  /** The results a payload carries (`operations.lastResults`), each reported at most once. */
  function reportOperationRuns(results: unknown): void {
    if (!Array.isArray(results)) return;
    for (const result of results) {
      const parsed = operationFinishedSchema.safeParse(result);
      if (parsed.success) reportOperationFinished(parsed.data, { late: true });
    }
  }

  const reportedAutomationIds = new Set<string>();
  function reportAutomationRun(
    run: AutomationRunFinished,
    { late = false, finishedAt = new Date().toISOString(), userRequested = false } = {},
  ): void {
    if (run.profileId !== ctx.myActiveProfileId.value || reportedAutomationIds.has(run.runId)) return;
    reportedAutomationIds.add(run.runId);
    const sourceAlertId = `automation:${run.runId}`;
    if (late && loadNotifiedOperationIds().includes(sourceAlertId)) return;
    rememberNotifiedOperation(sourceAlertId);
    const notifications = useNotificationStore();
    const workspace = ctx.payload.value?.appState?.workspaces?.find((ws) => ws.id === run.workspaceId);
    const failed = ["failed", "timed-out", "interrupted"].includes(run.state) || run.disabledReason === "failures";
    const title =
      run.disabledReason === "failures"
        ? "Automation disabled after failures"
        : run.state === "succeeded"
          ? "Automation completed"
          : `Automation ${run.state}`;
    const body =
      run.disabledReason === "failures"
        ? run.reason || run.resultExcerpt || "Disabled after repeated failures."
        : run.resultExcerpt || run.reason || workspace?.name || "Automation run finished";
    const urgency = failed ? "urgent" : "normal";
    const meta = {
      profileId: run.profileId,
      runId: run.runId,
      automationFailure: failed,
      automationOutcome: run.disabledReason === "failures" ? "disabled" : run.state,
      ...(userRequested ? { triggerType: "manual" } : {}),
    };
    const { event, inserted } = notifications.addAlertEvent({
      title,
      body,
      kind: failed ? "error" : "completed",
      tier: 2,
      urgency,
      workspaceId: run.workspaceId,
      workspaceName: workspace?.name || "Automation",
      viewId: `automation:${run.workspaceId}`,
      category: "automation",
      meta,
      sourceAlertId,
      occurredAt: finishedAt,
      historical: late,
    });
    if (!inserted) return;
    if (late) return;
    const shouldInterrupt = notifications.shouldInterruptBackground(event.id, {
      actionable: failed,
      explicitOptIn: userRequested,
    });
    if (!shouldInterrupt) return;
    notifications.pushToast({
      ...event,
      category: "automation",
      meta,
      sessionId: notifications.notificationSessionIdForEvent(event.id),
    });
    fireNotificationAlert(event.title, event.body, {
      tier: 2,
      urgency,
      sessionKey: sourceAlertId,
      dedupeKey: sourceAlertId,
      sessionId: notifications.notificationSessionIdForEvent(event.id),
    });
  }

  function reportAutomationRuns(results: unknown): void {
    if (!Array.isArray(results)) return;
    const replay: Array<{ run: AutomationRunFinished; finishedAt: string }> = [];
    for (const item of results) {
      if (!item || typeof item !== "object") continue;
      const { finishedAt, ...value } = item as Record<string, unknown>;
      const parsed = automationRunFinishedSchema.safeParse(value);
      if (parsed.success && typeof finishedAt === "string" && Number.isFinite(Date.parse(finishedAt))) {
        replay.push({ run: parsed.data, finishedAt });
      }
    }
    // Payloads may be newest-first. Insert older outcomes first so the newest
    // one owns the session projection while every replay remains quiet.
    replay.sort((a, b) => Date.parse(a.finishedAt) - Date.parse(b.finishedAt));
    for (const item of replay) reportAutomationRun(item.run, { late: true, finishedAt: item.finishedAt });
  }

  function reportAutomationAgentChanges(results: unknown, { late = false } = {}): void {
    if (!Array.isArray(results)) return;
    for (const item of results) {
      const parsed = automationAgentChangeSchema.safeParse(item);
      if (!parsed.success || parsed.data.profileId !== ctx.myActiveProfileId.value) continue;
      const change = parsed.data;
      const autoDisabled = change.source === "system" && change.action === "disabled";
      const clearsFailure = change.action === "enabled" || change.action === "deleted";
      const sourceAlertId = `automation-change:${change.changeId}`;
      if (loadNotifiedOperationIds().includes(sourceAlertId)) continue;
      rememberNotifiedOperation(sourceAlertId);
      const notifications = useNotificationStore();
      const title =
        change.source === "system"
          ? `Automation ${change.workspaceName} disabled`
          : `Agent ${change.action} automation ${change.workspaceName}`;
      const { event, inserted } = notifications.addAlertEvent({
        title,
        body: change.summary,
        kind: "completed",
        tier: 2,
        urgency: "normal",
        workspaceId: change.workspaceId,
        workspaceName: change.workspaceName,
        viewId: `automation:${change.workspaceId}`,
        threadKey: autoDisabled || clearsFailure ? "" : "changes",
        category: "automation",
        meta: {
          profileId: change.profileId,
          ...(autoDisabled
            ? { automationFailure: true, automationOutcome: "disabled" }
            : clearsFailure
              ? { automationFailure: false, automationOutcome: change.action }
              : {}),
        },
        sourceAlertId,
        occurredAt: change.at,
        historical: late,
      });
      if (!inserted) continue;
      if (late) continue;
      if (!notifications.shouldInterruptBackground(event.id, { actionable: autoDisabled })) continue;
      const sessionId = notifications.notificationSessionIdForEvent(event.id);
      notifications.pushToast({
        ...event,
        category: "automation",
        sessionId,
        meta: { automationFailure: autoDisabled },
      });
      fireNotificationAlert(event.title, event.body, {
        tier: 2,
        urgency: "normal",
        sessionKey: sourceAlertId,
        dedupeKey: sourceAlertId,
        sessionId,
      });
    }
  }

  // --- Workspace CRUD ----------------------------------------------------

  function confirmInApp({
    title,
    message,
    confirmLabel = "OK",
    cancelLabel = "Cancel",
    danger = false,
  }: {
    title: string;
    message: string;
    confirmLabel?: string;
    cancelLabel?: string;
    danger?: boolean;
  }): Promise<boolean> {
    // Preserve the currently-open overlay (e.g. SettingsDialog) so calls from
    // inside a parent dialog don't lose its state on cancel/confirm.
    const prevOverlay = ctx.overlay.value;
    const prevOverlayProps = ctx.overlayProps.value;
    return new Promise((resolve) => {
      let done = false;
      const finish = (value: boolean) => {
        if (done) return;
        done = true;
        if (prevOverlay && prevOverlay !== "ConfirmDialog") {
          ctx.overlay.value = prevOverlay;
          ctx.overlayProps.value = prevOverlayProps;
        } else {
          ctx.overlay.value = null;
          ctx.overlayProps.value = {};
        }
        resolve(value);
      };
      ctx.overlay.value = "ConfirmDialog";
      ctx.overlayProps.value = {
        eyebrow: "Confirm",
        title,
        message,
        confirmLabel,
        cancelLabel,
        danger,
        onCancel: () => finish(false),
        onConfirm: () => finish(true),
      };
    });
  }

  async function saveWorkspace(draft: AnyApi): Promise<void> {
    ctx.adoptPayload((await (ctx.getApi() as CallableTransport).saveWorkspace(draft)) as StatePayload);
  }

  /** Creates a group (a `kind: "group"` workspace) in the active profile. Resolves with its id. */
  async function createWorkspaceGroup(input: { name: string; icon: string; color: string }): Promise<string> {
    const name = input.name.trim();
    if (!name) throw new Error("Enter a name for the group.");
    const id = `group-${crypto.randomUUID()}`;
    await saveWorkspace({
      id,
      name,
      icon: input.icon.trim() || "📁",
      color: input.color,
      kind: "group",
      source: "manual",
      pluginId: "",
      cwd: "",
      notes: "",
      activePanelId: null,
      panels: [],
      profileId: ctx.myActiveProfileId.value || "default",
    });
    return id;
  }

  /** Files a workspace in a group (`groupId`) or takes it out of its group (empty `groupId`). */
  async function setWorkspaceGroup(workspaceId: string, groupId: string): Promise<void> {
    const ws = (ctx.payload.value?.appState?.workspaces || []).find((w: AnyApi) => w.id === workspaceId);
    if (!ws) throw new Error("The workspace no longer exists.");
    const next = cloneWorkspace(ws as AnyApi);
    if (groupId) next.groupId = groupId;
    else delete next.groupId;
    await saveWorkspace(next);
  }

  /**
   * Clear the workspace.review marker so the workspace stops being treated as a
   * PR review checkout. Also strips the auto-set "{Provider} review workspace
   * for ..." notes prefix — the runtime's repair pass uses that prefix as a
   * re-attach hint, so leaving it would let the next poll restore the marker.
   * The PR data on the server is not touched.
   */
  async function detachWorkspaceReview(workspaceId: string): Promise<void> {
    const ws = (ctx.payload.value?.appState?.workspaces || []).find((w: AnyApi) => w.id === workspaceId);
    if (!ws) return;
    const next: AnyApi = { ...(ws as AnyApi), review: null };
    if (REVIEW_WORKSPACE_NOTE_RE.test(String((ws as AnyApi).notes || ""))) {
      next.notes = "";
    }
    ctx.adoptPayload((await (ctx.getApi() as CallableTransport).saveWorkspace(next)) as StatePayload);
  }

  /**
   * Confirm-then-detach for the affordances that hang off the Review tab itself
   * — its context-menu entry and the close gesture on it. The sidebar and
   * Git-tab buttons keep their own prompts. Resolves true when the review link
   * was actually cleared.
   */
  async function confirmAndDetachWorkspaceReview(workspaceId: string): Promise<boolean> {
    const ws = (ctx.payload.value?.appState?.workspaces || []).find((w: AnyApi) => w.id === workspaceId);
    if (!(ws as AnyApi)?.review?.prKey) return false;
    const confirmed = await confirmInApp({
      title: "Detach from PR review?",
      message:
        "Unlink this workspace from its pull request. The Review tab disappears and agent tabs stop being launched with the review MCP bridge and its Git tools. Git itself never needed this — a push will go to this checkout's own branch instead of the pull request's source branch. The pull request on the server is not touched.",
      confirmLabel: "Detach",
    });
    if (!confirmed) return false;
    try {
      await detachWorkspaceReview(workspaceId);
      return true;
    } catch (err) {
      const { useNotificationStore } = await import("./notifications.js");
      useNotificationStore().pushEphemeralToast({
        title: "Detach failed",
        body: (err as Error)?.message || "Could not detach the workspace from its PR review.",
        kind: "error",
        durationMs: 6000,
      });
      return false;
    }
  }

  /**
   * Shared optimistic-removal core for deleteWorkspace and forceRemoveWorkspace:
   * strip the workspace from the local payload + active-workspace bookkeeping
   * immediately, fire the backend delete in the background (not awaited), and
   * surface a persistent error toast on failure. `variant` captures the two
   * callers' differing wording and disk-path handling:
   *   "delete"       — sends diskPath to the backend, surfaces a distinct
   *                     "couldn't remove from disk" toast for a soft backend
   *                     error, and includes copyPath on both toasts.
   *   "force-remove" — always deletes state-only (deleteFromDisk: false),
   *                     no disk-error check, no copyPath (nothing was ever
   *                     asked to be removed from disk).
   */
  function optimisticallyRemoveWorkspace(
    workspaceId: string,
    ws: AnyApi,
    wsName: string,
    options: { variant: "delete" | "force-remove"; deleteFromDisk: boolean; diskPath: string },
  ): void {
    const { variant, deleteFromDisk, diskPath } = options;
    const wasActive = ctx.myActiveWorkspaceId.value === workspaceId;
    const before = ctx.payload.value;
    const remainingWorkspaces = (before?.appState?.workspaces || []).filter((w: AnyApi) => w.id !== workspaceId);
    const nextActiveId = wasActive
      ? remainingWorkspaces.find((w: AnyApi) => w.kind !== "group")?.id || ""
      : ctx.myActiveWorkspaceId.value || "";
    // Track the id so any broadcast arriving before the backend finishes the
    // delete (e.g. from a docker poll) doesn't put the workspace back into
    // the sidebar tree.
    ctx.optimisticallyDeletedIds.value = new Set([...ctx.optimisticallyDeletedIds.value, workspaceId]);
    if (before) {
      ctx.payload.value = {
        ...before,
        appState: {
          ...(before.appState as AnyApi),
          workspaces: remainingWorkspaces,
          activeWorkspaceId: nextActiveId,
        },
      } as StatePayload;
    }

    // Note: not awaited. The user is free to navigate away. Errors land in a
    // sticky toast keyed off the workspace name + path so two failures don't
    // collapse into a single ambiguous error.
    void (async () => {
      try {
        const result = (await (ctx.getApi() as CallableTransport).deleteWorkspace(
          workspaceId,
          variant === "delete" ? { deleteFromDisk, diskPath } : { deleteFromDisk },
        )) as AnyApi;

        if (variant === "delete" && result?.deleteWorkspaceError) {
          // Backend deleted the workspace from state but couldn't remove
          // disk files. Surface the path + reason so the user can finish.
          // Lazy import keeps this file out of the notifications store's
          // dependency cycle.
          const { useNotificationStore } = await import("./notifications.js");
          const rawError = String(result.deleteWorkspaceError);
          const lowerError = rawError.toLowerCase();
          const isLocked = lowerError.includes("ebusy") || lowerError.includes("busy") || lowerError.includes("locked");
          const profileId = (ws as AnyApi).profileId || "default";
          useNotificationStore().pushPersistentToast({
            title: "Couldn't remove workspace",
            body: isLocked
              ? "Workspace folder could not be removed. Another process may be using this folder."
              : "Workspace folder could not be removed.",
            kind: "error",
            copyPath: diskPath,
            details: { rawError, workspaceTitle: wsName, path: diskPath },
            dedupeKey: `${profileId}:workspace-delete:${workspaceId}`,
            workspaceId,
            // Scope to the deleted workspace's own profile — other profiles
            // never saw this workspace and shouldn't see its failure.
            profileId,
          });
        }
        // Success path: ignore. The next broadcast will reconcile the payload
        // with what the backend now believes — which already matches our
        // optimistic state. Once the broadcast confirms the backend agrees
        // the workspace is gone, the suppression set self-clears in the
        // broadcast handler. Until then keep it suppressed.
      } catch (err: unknown) {
        const message = userFacingMessage(err, "Unknown error");
        // The IPC call failed outright (couldn't reach backend, schema
        // rejection, runtime threw). The workspace probably still exists
        // server-side, so unflag it and let the next broadcast restore it.
        const next = new Set(ctx.optimisticallyDeletedIds.value);
        next.delete(workspaceId);
        ctx.optimisticallyDeletedIds.value = next;
        const { useNotificationStore } = await import("./notifications.js");
        const profileId = (ws as AnyApi).profileId || "default";
        useNotificationStore().pushPersistentToast({
          title: "Couldn't remove workspace",
          body: "Workspace could not be removed.",
          kind: "error",
          ...(variant === "delete" ? { copyPath: diskPath } : {}),
          details: {
            rawError: message,
            workspaceTitle: wsName,
            ...(variant === "delete" ? { path: diskPath } : {}),
          },
          dedupeKey: `${profileId}:workspace-remove:${workspaceId}`,
          workspaceId,
          profileId,
        });
      }
    })();
  }

  /**
   * Optimistic workspace delete.
   *
   * Deleting a worktree-backed workspace (regular worktree, review checkout,
   * quickfix sandbox, task workspace) used to block the UI for 5–20 s while
   * the backend recursively removed thousands of node_modules files. The
   * user couldn't switch tabs, scroll the sidebar, or do anything else
   * during that wait. So now we:
   *
   *   1. Remove the workspace from the local sidebar tree immediately,
   *      switching the active workspace if needed.
   *   2. Fire the delete request in the background. We don't await it.
   *   3. On success: silent — the sidebar already shows the deletion.
   *   4. On error: push a sticky toast with the path and a "Copy path"
   *      button so the user can finish the cleanup in Explorer or a shell.
   *      The toast persists until the user dismisses it; whatever they
   *      switched to in the meantime keeps their attention.
   *
   * Backend-side state is the source of truth: the next broadcast after
   * removal will line up with our optimistic mutation, so nothing sticks
   * around in a half-deleted form.
   */
  async function deleteWorkspace(workspaceId: string): Promise<void> {
    const ws = (ctx.payload.value?.appState?.workspaces || []).find((w: AnyApi) => w.id === workspaceId);
    if (!ws) return;
    const isGroup = (ws as AnyApi).kind === "group";
    const isTaskAgent = (ws as AnyApi).kind === "task";
    const hasOwnWorktree = isTaskAgent && !!(ws as AnyApi).task?.worktreeBase;
    // Use the formatted display name so the prompt matches the sidebar card
    // and Telegram notification — without this, three "orders" task agents
    // would all confirm with "Delete task agent 'orders'?" and you couldn't
    // tell which one you're about to remove.
    const displayName = formatWorkspaceDisplayName(ws as AnyApi);
    const firstTitle = isGroup ? "Delete group" : isTaskAgent ? "Delete task agent" : "Delete workspace";
    // For a task agent without its own worktree, spell out exactly what's
    // touched on disk — only the agent's .strideterm/tasks/{taskId} folder.
    // The base directory and project files are left alone. The previous
    // "Delete workspace 'orders'?" wording made it sound like the entire
    // workspace directory was about to be removed.
    const firstMessage = isGroup
      ? `Delete group "${displayName}"?

Its workspaces are kept and become ungrouped.`
      : isTaskAgent
        ? hasOwnWorktree
          ? `Delete task agent "${displayName}"?`
          : `Delete task agent "${displayName}"?\n\nOnly the agent's state under .strideterm/tasks is removed. Your project files in ${(ws as AnyApi).cwd || "the workspace directory"} are kept.`
        : `Delete workspace "${displayName}"?`;
    const confirmed = await confirmInApp({
      title: firstTitle,
      message: firstMessage,
      confirmLabel: "Delete",
      danger: true,
    });
    if (!confirmed) return;

    // Detect worktree-backed kinds — these own a directory on disk that we
    // need to offer to remove. This covers all four variants: plain
    // `git worktree`, review checkout, quickfix sandbox, task agent worktree.
    const isWorktreeChild =
      ((ws as AnyApi).notes || "").startsWith("Worktree of ") ||
      (ws as AnyApi).review?.checkout?.mode === "managed-worktree" ||
      !!(ws as AnyApi).quickfix?.parentWorkspaceId ||
      hasOwnWorktree;
    const worktreePath =
      (ws as AnyApi).review?.checkout?.mode === "managed-worktree" && (ws as AnyApi).review?.checkout?.rootPath
        ? (ws as AnyApi).review.checkout.rootPath
        : (ws as AnyApi).quickfix?.rootPath || "";
    const diskPath = worktreePath || (isWorktreeChild && (ws as AnyApi).cwd ? (ws as AnyApi).cwd : "");

    let deleteFromDisk = false;
    if (diskPath) {
      const secondTitle = isTaskAgent ? "Delete agent worktree files?" : "Delete worktree files?";
      const secondMessage = isTaskAgent
        ? `Also delete the agent's worktree from disk?\n\n${diskPath}`
        : `Also delete the worktree files from disk?\n\n${diskPath}`;
      deleteFromDisk = await confirmInApp({
        title: secondTitle,
        message: secondMessage,
        confirmLabel: "Delete files",
        cancelLabel: "Keep files",
        danger: true,
      });
    }

    // Build a payload with the workspace already gone. Use shallow object
    // copies so Vue's reactivity treats this as a fresh ref assignment.
    // We don't need to clone deeply — the components that consume this
    // payload only need the workspaces array to be a new reference for the
    // computed selectors to refresh.
    const wsName = displayName || (ws as AnyApi).name || "";
    optimisticallyRemoveWorkspace(workspaceId, ws as AnyApi, wsName, {
      variant: "delete",
      deleteFromDisk,
      diskPath,
    });
  }

  // --- Tab management ----------------------------------------------------

  function ownerOfView(viewId: string): AnyApi | null {
    const wsId = viewId.split(":")[0];
    return wsId ? findProfileWorkspace(wsId) : null;
  }

  function offerJiraViewUndo(
    workspaceId: string,
    profileId: string,
    snapshot: JiraWorkspaceViewsState["views"][number] | undefined,
  ): void {
    if (!snapshot || snapshot.kind === "issues") return;
    const { createdAt: _createdAt, updatedAt: _updatedAt, ...saved } = snapshot;
    void _createdAt;
    void _updatedAt;
    const view = { ...saved, projectKeys: saved.projectKeys ?? null };
    useNotificationStore().pushEphemeralToast({
      title: `Closed Jira view "${snapshot.title}"`,
      body: "The saved view was removed from this workspace.",
      durationMs: 10_000,
      undo: {
        label: "Undo",
        run: async () => {
          const current = (ctx.payload.value as AnyApi)?.jiraWorkspaceViews?.[workspaceId] as
            JiraWorkspaceViewsState | undefined;
          const reopened = current?.views.some(
            (item) =>
              item.viewId === view.viewId ||
              (item.kind !== "issues" && item.kind === view.kind && item.boardId === view.boardId),
          );
          if (reopened) throw new Error("This board tab was already reopened.");
          const state = await (ctx.getApi() as CallableTransport).saveJiraWorkspaceView({ workspaceId, view });
          if (state && state.profileId === profileId) mergeJiraViewState(workspaceId, state);
        },
      },
    });
  }

  function closeTab(viewId: string): void {
    if (!viewId) return;
    if (isReviewProviderViewId(viewId)) return;
    if (isJiraViewId(viewId)) {
      const workspace = (ctx.payload.value as AnyApi)?.workspace;
      const activeWs = workspace?.workspace || workspace?.project;
      const workspaceId = String((activeWs as AnyApi)?.id || "");
      const jiraViewId = jiraViewIdFromTab(viewId, workspaceId);
      if (!workspaceId || !jiraViewId || jiraViewId === "issues" || (activeWs as AnyApi)?.kind === "jira-board") return;
      const api = ctx.getApi() as CallableTransport;
      if (!api?.removeJiraWorkspaceView) return;
      const profileId = String((activeWs as AnyApi)?.profileId || "default");
      const snapshot = (
        (ctx.payload.value as AnyApi)?.jiraWorkspaceViews?.[workspaceId] as JiraWorkspaceViewsState | undefined
      )?.views.find((item) => item.viewId === jiraViewId);
      const previousSplit = ctx.splitGroup.value;
      const previousActiveViewId = ctx.activeViewId.value;
      let fallbackActiveViewId: string | null = previousActiveViewId;
      let optimisticSplit = previousSplit;
      if (previousSplit) {
        const remaining = previousSplit.viewIds.filter((id) => id !== viewId);
        ctx.splitGroup.value = remaining.length >= 2 ? { ...previousSplit, viewIds: remaining } : null;
        optimisticSplit = ctx.splitGroup.value;
      }
      if (previousActiveViewId === viewId) {
        fallbackActiveViewId = ctx.workspaceTabs.value.find((tab) => tab.id !== viewId)?.id || null;
        ctx.activeViewId.value = fallbackActiveViewId;
      }
      void api
        .removeJiraWorkspaceView({ workspaceId, viewId: jiraViewId })
        .then((state) => {
          if (state?.workspaceId !== workspaceId) return;
          offerJiraViewUndo(workspaceId, profileId, snapshot);
          const currentPayload = ctx.payload.value as AnyApi;
          if (currentPayload) {
            ctx.adoptPayload({
              ...currentPayload,
              jiraWorkspaceViews: { ...(currentPayload.jiraWorkspaceViews || {}), [workspaceId]: state },
            } as StatePayload);
          }
          if (previousActiveViewId === viewId && ctx.activeViewId.value === fallbackActiveViewId) {
            const selectedViewId = String(state.activeViewId || "issues");
            const selectedTabId = jiraViewTabId(workspaceId, selectedViewId);
            if (ctx.workspaceTabs.value.some((tab) => tab.id === selectedTabId)) ctx.activeViewId.value = selectedTabId;
          }
        })
        .catch(async (err: Error) => {
          if (ctx.activeViewId.value === fallbackActiveViewId) ctx.activeViewId.value = previousActiveViewId;
          if (ctx.splitGroup.value === optimisticSplit) ctx.splitGroup.value = previousSplit;
          const { useNotificationStore } = await import("./notifications.js");
          useNotificationStore().pushPersistentToast({
            title: "Couldn't close Jira view",
            body: userFacingMessage(err, "Unknown error"),
            kind: "error",
            profileId: (activeWs as AnyApi)?.profileId || "default",
          });
        });
      return;
    }
    // The Review tab is not a panel — it exists for as long as the workspace is
    // linked to a PR, so there is nothing to hide and closing it used to be a
    // silent no-op. Offer the detach that actually removes it instead, so the
    // close gesture (Ctrl+W, tab menu) leads somewhere.
    if (isReviewViewId(viewId)) {
      void confirmAndDetachWorkspaceReview(viewId.replace(/^review:/, ""));
      return;
    }
    // A borrowed Companion Primary is only HOSTED here — closing it is the
    // owning workspace's call. Falling through would hide the alias locally
    // (it matches no panel of this workspace) and the live conversation would
    // silently disappear from the loop it is driving. Ctrl+W reaches this
    // directly, so the guard cannot live in the tab strip alone.
    if (isCompanionPrimaryViewId(viewId)) return;

    if (ctx.splitGroup.value) {
      const next = ctx.splitGroup.value.viewIds.filter((id) => id !== viewId);
      ctx.splitGroup.value = next.length >= 2 ? { ...ctx.splitGroup.value, viewIds: next } : null;
    }

    const workspace = (ctx.payload.value as AnyApi)?.workspace;
    const activeWs = workspace?.workspace || workspace?.project;
    const sessionId = viewId;
    const panelId = sessionId.split(":").slice(1).join(":");
    const owner = (ownerOfView(viewId) ?? activeWs) as AnyApi;
    const isWorkspacePanel = owner?.panels?.some((p: AnyApi) => p.id === panelId);

    if (isGitViewId(viewId) || isDockerViewId(viewId) || !isWorkspacePanel) {
      ctx.hiddenViewIds.value = new Set([...ctx.hiddenViewIds.value, viewId]);
      if (ctx.activeViewId.value === viewId) {
        const tabs = getWorkspaceTabs({
          workspace,
          payload: ctx.payload.value,
          hiddenViewIds: ctx.hiddenViewIds.value,
          isContainerRunning,
        });
        ctx.activeViewId.value = (tabs as WorkspaceTab[]).find((t) => t.id !== viewId)?.id || null;
      }
      const _api = ctx.getApi() as CallableTransport;
      if (!isGitViewId(viewId) && !isDockerViewId(viewId) && _api.closeTerminal) {
        (_api.closeTerminal(viewId) as Promise<StatePayload>)
          .then((p) => {
            ctx.adoptPayload(p);
          })
          .catch(async (err: Error) => {
            const { useNotificationStore } = await import("./notifications.js");
            useNotificationStore().pushPersistentToast({
              title: "Couldn't close tab",
              body: userFacingMessage(err, "Unknown error"),
              kind: "error",
              profileId: (activeWs as AnyApi)?.profileId || "default",
            });
          });
      }
      return;
    }

    if (!owner) return;
    if (owner.panels.length <= 1 && owner.kind !== "docker") return;

    const nextWorkspace = cloneWorkspace(owner);
    nextWorkspace.panels = nextWorkspace.panels.filter((p: AnyApi) => p.id !== panelId);
    if (nextWorkspace.activePanelId === panelId) {
      nextWorkspace.activePanelId = nextWorkspace.panels[0]?.id || "";
    }
    if (ctx.activeViewId.value === viewId) {
      const tabs = getWorkspaceTabs({
        workspace,
        payload: ctx.payload.value,
        hiddenViewIds: ctx.hiddenViewIds.value,
        isContainerRunning,
      });
      ctx.activeViewId.value = ctx.splitGroup.value?.viewIds[0] || (tabs as WorkspaceTab[])[0]?.id || null;
    }
    (ctx.getApi() as CallableTransport)
      .saveWorkspace(nextWorkspace)
      .then((p) => {
        ctx.adoptPayload(p as StatePayload);
      })
      .catch(async (err: Error) => {
        console.warn("[closeTab] failed to save workspace after panel removal:", err?.message || err);
        // The backend refused (e.g. an active companion loop is attached to
        // this panel). ctx.payload.value was never updated, so the tab is
        // still there — restore the active view so the user lands back on
        // it instead of the next tab over, and say why.
        ctx.activeViewId.value = viewId;
        const { useNotificationStore } = await import("./notifications.js");
        useNotificationStore().pushPersistentToast({
          title: "Couldn't close tab",
          body: userFacingMessage(err, "Unknown error"),
          kind: "error",
          profileId: (activeWs as AnyApi)?.profileId || "default",
        });
      });
  }

  async function quickAddTab(cwdOverride = ""): Promise<void> {
    const workspace = (ctx.payload.value as AnyApi)?.workspace;
    const activeWs = workspace?.workspace || workspace?.project;
    if (!activeWs || (activeWs as AnyApi).kind === "docker" || isProviderInboxKind((activeWs as AnyApi).kind)) return;

    const nextWorkspace = cloneWorkspace(activeWs as AnyApi);
    const panelId = `panel-${crypto.randomUUID()}`;
    const panel: AnyApi = {
      id: panelId,
      title: `${APP_CONFIG.ui.numberedPanelTitlePrefix} ${nextWorkspace.panels.length + 1}`,
      command: "",
      shell: true,
      startup: APP_CONFIG.ui.defaultPanelStartup,
    };
    if (cwdOverride) panel.cwd = cwdOverride;
    nextWorkspace.panels.push(panel);
    nextWorkspace.activePanelId = panelId;
    await ctx.withSuppressedBroadcast(async () => {
      ctx.adoptPayload((await (ctx.getApi() as CallableTransport).saveWorkspace(nextWorkspace)) as StatePayload);
    });
    ctx.activeViewId.value = `${nextWorkspace.id}:${panelId}`;
  }

  /**
   * Starts a terminal that lives inside a Files commander instead of the tab
   * strip.
   */
  function findProfileWorkspace(workspaceId: string): AnyApi | null {
    const profileId = ctx.myActiveProfileId.value;
    const found = ((ctx.payload.value as AnyApi)?.appState?.workspaces || []).find(
      (w: AnyApi) => w.id === workspaceId && (!profileId || (w.profileId || "default") === profileId),
    );
    return found ?? null;
  }

  async function openHostedTerminal(
    workspaceId: string,
    hostViewId: string,
    options: { cwd?: string; command?: string; title?: string } = {},
  ): Promise<string> {
    const owner = findProfileWorkspace(workspaceId);
    const hostExists = owner?.panels?.some((p: AnyApi) => p.command === "__files__" && `files:${p.id}` === hostViewId);
    if (!owner || !hostExists) throw new Error("The Files tab is no longer part of its workspace.");

    const nextWorkspace = cloneWorkspace(owner);
    const panelId = `panel-${crypto.randomUUID()}`;
    const panel: AnyApi = {
      id: panelId,
      title: options.title || `${APP_CONFIG.ui.numberedPanelTitlePrefix} ${nextWorkspace.panels.length + 1}`,
      command: options.command || "",
      shell: true,
      startup: APP_CONFIG.ui.defaultPanelStartup,
      hostedBy: hostViewId,
    };
    if (options.cwd) panel.cwd = options.cwd;
    nextWorkspace.panels.push(panel);
    await ctx.withSuppressedBroadcast(async () => {
      ctx.adoptPayload((await (ctx.getApi() as CallableTransport).saveWorkspace(nextWorkspace)) as StatePayload);
    });
    return `${nextWorkspace.id}:${panelId}`;
  }

  async function moveHostedTerminalToTab(workspaceId: string, panelId: string): Promise<void> {
    const owner = findProfileWorkspace(workspaceId);
    if (!owner || !owner.panels?.some((p: AnyApi) => p.id === panelId)) {
      throw new Error("The terminal is no longer part of this workspace.");
    }
    const nextWorkspace = cloneWorkspace(owner);
    nextWorkspace.panels = nextWorkspace.panels.map((p: AnyApi) => (p.id === panelId ? { ...p, hostedBy: "" } : p));
    nextWorkspace.activePanelId = panelId;
    await ctx.withSuppressedBroadcast(async () => {
      ctx.adoptPayload((await (ctx.getApi() as CallableTransport).saveWorkspace(nextWorkspace)) as StatePayload);
    });
    if (ctx.myActiveWorkspaceId.value !== workspaceId) await ctx.activateWorkspaceInGrid(workspaceId);
    ctx.activeViewId.value = `${nextWorkspace.id}:${panelId}`;
  }

  /**
   * Opens the SFTP browser of an SSH tab: the existing browser tab of that SSH tab when there is one, else a new
   * `__sftp__` tab that remembers which tab (and host) it browses.
   */
  async function openSftpTab(sourcePanelId: string): Promise<void> {
    const workspace = (ctx.payload.value as AnyApi)?.workspace;
    const activeWs = workspace?.workspace || workspace?.project;
    if (!activeWs) throw new Error("Choose a workspace first.");
    const source = (activeWs.panels || []).find((p: AnyApi) => p.id === sourcePanelId);
    if (!source || source.launch?.kind !== "ssh") throw new Error("Open the file browser from an SSH tab.");
    const existing = (activeWs.panels || []).find(
      (p: AnyApi) => p.command === "__sftp__" && p.sftp?.sourcePanelId === sourcePanelId,
    );
    if (existing) {
      ctx.activeViewId.value = `sftp:${existing.id}`;
      return;
    }
    const nextWorkspace = cloneWorkspace(activeWs as AnyApi);
    const panelId = `panel-${crypto.randomUUID()}`;
    const sftp: AnyApi = { sourcePanelId };
    if (source.launch.sshHostId) sftp.sshHostId = source.launch.sshHostId;
    if (source.launch.sshInline) sftp.sshInline = source.launch.sshInline;
    nextWorkspace.panels.push({
      id: panelId,
      title: `Files · ${source.title || "SSH"}`,
      command: "__sftp__",
      shell: false,
      startup: "none",
      sftp,
    });
    nextWorkspace.activePanelId = panelId;
    await ctx.withSuppressedBroadcast(async () => {
      ctx.adoptPayload((await (ctx.getApi() as CallableTransport).saveWorkspace(nextWorkspace)) as StatePayload);
    });
    ctx.activeViewId.value = `sftp:${panelId}`;
  }

  let pendingSftpSource: Promise<unknown> = Promise.resolve();
  function getOrCreateSftpSource(
    workspaceId: string,
    title: string,
    connection: { sshHostId: string } | { sshInline: Record<string, unknown> },
  ): Promise<{ workspaceId: string; panelId: string; label: string }> {
    const next = pendingSftpSource.then(async () => {
      const current = (ctx.payload.value as AnyApi)?.workspace;
      const workspace = current?.workspace || current?.project;
      if (workspace?.id !== workspaceId || !["terminal", "task"].includes(workspace.kind)) {
        throw new Error("Choose the original terminal workspace before connecting.");
      }
      if ((workspace.profileId || "default") !== (ctx.myActiveProfileId.value || "default")) {
        throw new Error("The workspace belongs to a different profile.");
      }
      if (workspace.sandboxEnabled) throw new Error("SSH sources are unavailable in isolated workspaces.");
      const existing =
        "sshHostId" in connection
          ? (workspace.panels || []).find(
              (panel: AnyApi) =>
                (panel.launch?.kind === "ssh" && panel.launch.sshHostId === connection.sshHostId) ||
                (panel.command === "__sftp__" &&
                  !panel.sftp?.sourcePanelId &&
                  panel.sftp?.sshHostId === connection.sshHostId),
            )
          : undefined;
      if (existing) return { workspaceId, panelId: existing.id, label: title };

      const nextWorkspace = cloneWorkspace(workspace);
      const panelId = `panel-${crypto.randomUUID()}`;
      nextWorkspace.panels.push({
        id: panelId,
        title: `Files · ${title}`,
        command: "__sftp__",
        shell: false,
        startup: "none",
        sftp: connection,
      });
      await ctx.withSuppressedBroadcast(async () => {
        ctx.adoptPayload((await (ctx.getApi() as CallableTransport).saveWorkspace(nextWorkspace)) as StatePayload);
      });
      return { workspaceId, panelId, label: title };
    });
    pendingSftpSource = next.catch(() => undefined);
    return next;
  }

  async function quickAddTemplateTab(
    command: string,
    title: string,
    cwdOverride = "",
    options: Record<string, unknown> = {},
  ): Promise<void> {
    const workspace = (ctx.payload.value as AnyApi)?.workspace;
    const activeWs = workspace?.workspace || workspace?.project;
    if (options.workspaceId && activeWs?.id !== options.workspaceId) {
      throw new Error("Choose the original workspace before opening this tab.");
    }
    if (options.kind === "ssh") {
      const expectedProfile = ctx.myActiveProfileId.value || "default";
      if (!activeWs || !["terminal", "task"].includes((activeWs as AnyApi).kind))
        throw new Error("Choose a terminal workspace before creating an SSH tab.");
      if (((activeWs as AnyApi).profileId || "default") !== expectedProfile)
        throw new Error(
          "The active workspace belongs to a different profile. Select a workspace in the active profile before connecting.",
        );
    }
    if (!activeWs || (activeWs as AnyApi).kind === "docker" || isProviderInboxKind((activeWs as AnyApi).kind)) {
      if (options.kind === "ssh") throw new Error("Choose a terminal workspace before creating an SSH tab.");
      return;
    }

    if (
      options.agentResume &&
      (ctx.getApi().isRemote ||
        activeWs.kind !== "terminal" ||
        (activeWs.profileId || "default") !== (ctx.myActiveProfileId.value || "default"))
    ) {
      throw new Error("Select the original local workspace to resume this conversation.");
    }
    const nextWorkspace = cloneWorkspace(activeWs as AnyApi);
    const panelId = `panel-${crypto.randomUUID()}`;
    const isBrowser = /^https?:\/\//i.test(command || "");
    const isFiles = command === "__files__";
    const isTaskDashboard = command === "__task-dashboard__";
    const isVirtual = isFiles || isTaskDashboard;
    const panel: AnyApi = {
      id: panelId,
      title: title || "Shell",
      command: command || "",
      shell: !isVirtual,
      startup: isVirtual
        ? "none"
        : options.agentResume
          ? APP_CONFIG.ui.manualPanelStartup
          : APP_CONFIG.ui.defaultPanelStartup,
    };
    if (isBrowser && options.isolatedBrowserSession === true) panel.isolatedBrowserSession = true;
    if (options.sshMcpEnabled === true && options.kind !== "ssh") panel.sshMcpEnabled = true;
    if (options.sandboxShell === true && options.kind !== "ssh") panel.sandboxShell = true;
    if (cwdOverride) panel.cwd = cwdOverride;
    if (options.kind === "ssh") {
      // Two valid shapes: saved host reference, or inline ad-hoc definition.
      // Preference is explicit — callers can only ever pass one.
      panel.launch = options.sshInline
        ? { kind: "ssh", sshInline: options.sshInline }
        : { kind: "ssh", sshHostId: options.sshHostId };
      if (options.tmux) panel.launch.tmux = options.tmux;
      else if (typeof options.remoteCwd === "string" && options.remoteCwd.trim())
        panel.launch.remoteCwd = options.remoteCwd.trim();
    }
    nextWorkspace.panels.push(panel);
    nextWorkspace.activePanelId = panelId;
    const nextViewId = isBrowser
      ? `browser:${panelId}`
      : isFiles
        ? `files:${panelId}`
        : isTaskDashboard
          ? `task-dashboard:${panelId}`
          : `${nextWorkspace.id}:${panelId}`;
    await ctx.withSuppressedBroadcast(async () => {
      ctx.adoptPayload((await (ctx.getApi() as CallableTransport).saveWorkspace(nextWorkspace)) as StatePayload);
    });
    if (options.agentResume) {
      // Start only on this explicit request. A manual tab stays dormant on subsequent workspace startup.
      ctx.adoptPayload((await (ctx.getApi() as CallableTransport).activateSession(nextViewId)) as StatePayload);
    }
    ctx.activeViewId.value = nextViewId;
  }

  // --- Layout / split ----------------------------------------------------

  function pickLayout(layout: string): void {
    // The picker is shared between the terminal-toolbar Split button (which
    // operates on the active workspace's tabs) and the WorkspaceLayoutChip in
    // the hero strip (which operates on the multi-workspace grid). Dispatch
    // by the picker's opener mode — see WorkspaceActionsCtx.layoutPickerMode.
    const mode = ctx.layoutPickerMode.value;

    if (mode === "grid" || (mode === "auto" && ctx.isGridVisible.value)) {
      // When the grid is already visible, just re-shape it. Going through
      // the store wrapper pre-empts active-cell truncation before truncation
      // drops cells beyond the new slot count — without that guard a 4 → 2
      // cell shrink would evict the focused workspace and the entire grid
      // would vanish. When the grid is NOT visible yet (chip click in solo
      // mode), boot it with the current workspace in slot 0.
      const dispatch = ctx.isGridVisible.value ? ctx.setGridLayout(layout) : ctx.enableWorkspaceGrid(layout);
      dispatch.catch(async (err: unknown) => {
        const { useNotificationStore } = await import("./notifications.js");
        useNotificationStore().showError("Couldn't change layout", err);
      });
      return;
    }

    // Tab-split path: build a split group from the active tab + siblings.
    const slots = LAYOUTS[layout]?.slots || 1;
    const tabs = ctx.workspaceTabs.value;
    const groupIds: string[] = [ctx.activeViewId.value!];
    for (const tab of tabs) {
      if (groupIds.length >= slots) break;
      if (!groupIds.includes(tab.id)) groupIds.push(tab.id);
    }
    ctx.splitGroup.value = groupIds.length >= 2 ? { layout, viewIds: groupIds.slice(0, slots) } : null;
  }

  function disbandSplit(): void {
    ctx.splitGroup.value = null;
  }

  function ctxRemoveFromGroup(viewId: string): void {
    if (!ctx.splitGroup.value) return;
    const next = ctx.splitGroup.value.viewIds.filter((id) => id !== viewId);
    ctx.splitGroup.value = next.length >= 2 ? { ...ctx.splitGroup.value, viewIds: next } : null;
  }

  function ctxAddToGroup(viewId: string): void {
    if (!ctx.splitGroup.value) return;
    const slots = LAYOUTS[ctx.splitGroup.value.layout]?.slots || 2;
    if (ctx.splitGroup.value.viewIds.length < slots && !ctx.splitGroup.value.viewIds.includes(viewId)) {
      ctx.splitGroup.value = { ...ctx.splitGroup.value, viewIds: [...ctx.splitGroup.value.viewIds, viewId] };
    }
  }

  function swapInSplit(aViewId: string, bViewId: string): void {
    if (!ctx.splitGroup.value) return;
    if (!aViewId || !bViewId || aViewId === bViewId) return;
    const ids = ctx.splitGroup.value.viewIds;
    const iA = ids.indexOf(aViewId);
    const iB = ids.indexOf(bViewId);
    if (iA < 0 || iB < 0) return;
    const next = [...ids];
    next[iA] = bViewId;
    next[iB] = aViewId;
    ctx.splitGroup.value = { ...ctx.splitGroup.value, viewIds: next };
  }

  // --- Session / panel ---------------------------------------------------

  async function restartSession(
    viewId: string,
    options: { sshPasswordSignIn?: boolean; agentSignIn?: boolean } = {},
  ): Promise<void> {
    if (!viewId) return;
    // A companion's Primary tab shows a session owned by another workspace.
    const sessionId = tabSessionId(ctx.workspaceTabs.value.find((tab) => tab.id === viewId)) || viewId;
    ctx.adoptPayload((await ctx.getApi().restartTerminal(sessionId, options)) as StatePayload);
    ctx.activeViewId.value = viewId;
  }

  async function reorderPanels(draggedViewId: string, dropViewId: string, insertBefore: boolean): Promise<void> {
    const workspace = (ctx.payload.value as AnyApi)?.workspace;
    const draggedTarget = getWorkspacePanelByViewId(draggedViewId, workspace, viewIdHelpers);
    const dropTarget = getWorkspacePanelByViewId(dropViewId, workspace, viewIdHelpers);
    if (!draggedTarget || !dropTarget || (draggedTarget as AnyApi).workspace.id !== (dropTarget as AnyApi).workspace.id)
      return;

    const nextWorkspace = cloneWorkspace((draggedTarget as AnyApi).workspace);
    const fromIndex = nextWorkspace.panels.findIndex((p: AnyApi) => p.id === (draggedTarget as AnyApi).panel.id);
    const toIndex = nextWorkspace.panels.findIndex((p: AnyApi) => p.id === (dropTarget as AnyApi).panel.id);
    if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return;

    const [movedPanel] = nextWorkspace.panels.splice(fromIndex, 1);
    const insertionIndex = insertBefore
      ? toIndex - (fromIndex < toIndex ? 1 : 0)
      : toIndex + (fromIndex < toIndex ? 0 : 1);
    nextWorkspace.panels.splice(Math.max(0, insertionIndex), 0, movedPanel);

    // Optimistic update — saveWorkspace on the backend also runs refreshGit
    // (~10 git subprocesses), which on a real repo adds hundreds of ms before
    // the new order becomes visible. Reflect the reorder locally right away
    // so the drop feels instant; the backend response overwrites it when ready.
    const prevPayload = ctx.payload.value;
    const wrapper = (prevPayload as AnyApi)?.workspace;
    if (wrapper?.workspace?.id === nextWorkspace.id) {
      const panelOrder = new Map(nextWorkspace.panels.map((p: AnyApi, i: number) => [p.id, i]));
      const reorderedSessions = [...(wrapper.sessions || [])].sort(
        (a: AnyApi, b: AnyApi) =>
          ((panelOrder.get(a.panelId) as number | undefined) ?? 999) -
          ((panelOrder.get(b.panelId) as number | undefined) ?? 999),
      );
      const prevWorkspaces = (prevPayload as AnyApi)?.appState?.workspaces || [];
      const nextWorkspaces = (prevWorkspaces as AnyApi[]).map((w: AnyApi) =>
        w.id === nextWorkspace.id ? nextWorkspace : w,
      );
      ctx.payload.value = {
        ...(prevPayload as AnyApi),
        workspace: { workspace: nextWorkspace, project: nextWorkspace, sessions: reorderedSessions },
        appState: { ...(prevPayload as AnyApi).appState, workspaces: nextWorkspaces },
      } as StatePayload;
    }

    try {
      ctx.adoptPayload((await (ctx.getApi() as CallableTransport).saveWorkspace(nextWorkspace)) as StatePayload);
    } catch (err) {
      if (prevPayload) ctx.payload.value = prevPayload;
      throw err;
    }
  }

  async function renameTab(viewId: string, title: string): Promise<void> {
    const workspace = (ctx.payload.value as AnyApi)?.workspace;
    const target = getWorkspacePanelByViewId(viewId, workspace, viewIdHelpers) as AnyApi;
    if (!target || !title?.trim() || title.trim() === target.panel.title) return;

    const nextWorkspace = cloneWorkspace(target.workspace);
    nextWorkspace.panels = nextWorkspace.panels.map((p: AnyApi) =>
      p.id === target.panel.id ? { ...p, title: title.trim() } : p,
    );
    ctx.adoptPayload((await (ctx.getApi() as CallableTransport).saveWorkspace(nextWorkspace)) as StatePayload);
  }

  function currentJiraViewState(): { workspaceId: string; state: JiraWorkspaceViewsState } | null {
    const workspaceId = ctx.myActiveWorkspaceId.value;
    if (!workspaceId) return null;
    const payload = ctx.payload.value as AnyApi;
    const workspace = payload?.workspace?.workspace || payload?.workspace?.project;
    const entry = (payload?.appState?.workspaces || []).find((item: AnyApi) => item.id === workspaceId);
    const profileId = String(entry?.profileId || workspace?.profileId || "default");
    const state = payload?.jiraWorkspaceViews?.[workspaceId] as JiraWorkspaceViewsState | undefined;
    if (
      !workspace ||
      workspace.id !== workspaceId ||
      (workspace.kind !== "jira" && workspace.kind !== "jira-board") ||
      profileId !== (ctx.myActiveProfileId.value || "default") ||
      !state ||
      state.workspaceId !== workspaceId ||
      state.profileId !== profileId
    )
      return null;
    return { workspaceId, state };
  }

  function mergeJiraViewState(workspaceId: string, state: JiraWorkspaceViewsState): void {
    if (state.workspaceId !== workspaceId) throw new Error("Jira view response belongs to another workspace.");
    const current = ctx.payload.value as AnyApi;
    if (!current) return;
    const workspaceEntry = (current.appState?.workspaces || []).find((item: AnyApi) => item.id === workspaceId);
    if (String(workspaceEntry?.profileId || "default") !== state.profileId) return;
    ctx.payload.value = {
      ...current,
      jiraWorkspaceViews: { ...(current.jiraWorkspaceViews || {}), [workspaceId]: state },
    } as StatePayload;
  }

  async function renameJiraWorkspaceView(tabId: string, title: string): Promise<void> {
    const current = currentJiraViewState();
    const viewId = current && jiraViewIdFromTab(tabId, current.workspaceId);
    const view = viewId && viewId !== "issues" ? current?.state.views.find((item) => item.viewId === viewId) : null;
    const cleanTitle = title.trim();
    if (!current || !view || !cleanTitle || cleanTitle.length > 200) {
      throw new Error("This Jira view cannot be renamed in the current workspace.");
    }
    const api = ctx.getApi() as CallableTransport;
    if (typeof api.renameJiraWorkspaceView !== "function") throw new Error("Renaming Jira views is unavailable.");
    const state = await api.renameJiraWorkspaceView({
      workspaceId: current.workspaceId,
      viewId: view.viewId,
      title: cleanTitle,
    });
    if (state) mergeJiraViewState(current.workspaceId, state);
  }

  /**
   * Opens a saved Jira board tab as a workspace of its own (a `jira-board` child of the Jira inbox). The board view
   * is saved before anything is activated, and a child whose view could not be saved is removed again, so a failure
   * never leaves a workspace that opens to an empty tab.
   */
  async function openJiraViewInOwnWorkspace(tabId: string): Promise<void> {
    const current = currentJiraViewState();
    const viewId = current && jiraViewIdFromTab(tabId, current.workspaceId);
    const view = viewId && viewId !== "issues" ? current?.state.views.find((item) => item.viewId === viewId) : null;
    if (!current || !view || view.kind !== "board" || view.boardId === null)
      throw new Error("Only a saved board tab can open in its own workspace.");
    const api = ctx.getApi() as CallableTransport;
    if (typeof api.saveJiraWorkspaceView !== "function")
      throw new Error("Saving a board view is not available in this session.");
    const workspaces = ((ctx.payload.value as AnyApi)?.appState?.workspaces || []) as AnyApi[];
    const parent = workspaces.find((item) => item.id === current.workspaceId);
    if (!parent || parent.kind !== "jira") throw new Error("This tab does not belong to a Jira workspace.");
    const profileId = String(parent.profileId || "default");
    const boardId = String(view.boardId);
    const existing = workspaces.find(
      (item) =>
        item.kind === "jira-board" &&
        String(item.profileId || "default") === profileId &&
        item.jiraBoard?.parentWorkspaceId === parent.id &&
        item.jiraBoard.connectionId === view.connectionId &&
        item.jiraBoard.boardId === boardId,
    );
    if (existing) {
      await ctx.activateWorkspaceInGrid(existing.id);
      return;
    }
    const child: AnyApi = {
      ...parent,
      id: crypto.randomUUID(),
      name: view.boardName,
      kind: "jira-board",
      profileId,
      connectionId: view.connectionId,
      cwd: "",
      gitRoots: [],
      activeRootPath: "",
      panels: [],
      activePanelId: null,
      activeViewId: null,
      splitLayout: null,
      splitViewIds: [],
      notes: "",
      review: null,
      quickfix: null,
      task: null,
      starred: false,
      workItems: [],
      internalMcpEnabled: false,
      jiraMcpEnabled: false,
      githubMcpEnabled: false,
      gitlabMcpEnabled: false,
      jiraMcpCommentDrafts: [],
      jiraBoard: {
        parentWorkspaceId: parent.id,
        connectionId: view.connectionId,
        boardId,
        boardName: view.boardName,
        ...(view.projectKeys !== undefined ? { projectKeys: [...view.projectKeys] } : {}),
      },
      lastWorkedAt: undefined,
    };
    const childView: JiraWorkspaceViewInput = {
      kind: "board",
      connectionId: view.connectionId,
      boardId: view.boardId,
      boardName: view.boardName,
      title: view.title,
      mode: view.mode,
      sprintId: view.sprintId,
      quickFilterIds: [...view.quickFilterIds],
      assignee: view.assignee,
      doneWithinDays: view.doneWithinDays,
      ...(view.presentation ? { presentation: view.presentation } : {}),
      ...(view.statusFilter !== undefined ? { statusFilter: view.statusFilter } : {}),
      ...(view.projectKeys !== undefined ? { projectKeys: [...view.projectKeys] } : {}),
    };
    let createdChildId = "";
    try {
      await saveWorkspace(child);
      createdChildId = child.id;
      await api.saveJiraWorkspaceView({ workspaceId: child.id, view: childView });
      createdChildId = "";
      await ctx.activateWorkspaceInGrid(child.id);
    } catch (cause) {
      if (createdChildId) {
        try {
          await api.deleteWorkspace(createdChildId, { deleteFromDisk: false });
        } catch (cleanupCause) {
          throw new Error(
            `${userFacingMessage(cause, "The board could not be saved")}. The half-created workspace could not be removed either: ${userFacingMessage(cleanupCause, "unknown error")}`,
            { cause: cleanupCause },
          );
        }
      }
      if (/was superseded/i.test(userFacingMessage(cause, ""))) return;
      throw cause;
    }
  }

  async function reorderJiraWorkspaceViews(orderedViewIds: string[]): Promise<void> {
    const current = currentJiraViewState();
    if (!current) throw new Error("Jira view ordering is unavailable in the current workspace.");
    const currentIds = current.state.views.filter((item) => item.viewId !== "issues").map((item) => item.viewId);
    if (
      orderedViewIds.length !== currentIds.length ||
      new Set(orderedViewIds).size !== currentIds.length ||
      orderedViewIds.some((id) => !currentIds.includes(id))
    ) {
      throw new Error("The Jira view order changed. Refresh the workspace and try again.");
    }
    const api = ctx.getApi() as CallableTransport;
    if (typeof api.reorderJiraWorkspaceViews !== "function") throw new Error("Reordering Jira views is unavailable.");
    const state = await api.reorderJiraWorkspaceViews({
      workspaceId: current.workspaceId,
      viewIds: orderedViewIds,
    });
    if (state) mergeJiraViewState(current.workspaceId, state);
  }

  async function createWorktree(
    workspaceId: string,
    name: string,
    rootPath = "",
    baseCommit = "",
    baseRef = "",
  ): Promise<void> {
    if (!workspaceId || !name) return;
    ctx.adoptPayload(
      (await (ctx.getApi() as CallableTransport).createWorktree({
        workspaceId,
        name,
        rootPath,
        ...(baseCommit ? { baseCommit } : {}),
        ...(baseRef ? { baseRef } : {}),
      })) as StatePayload,
    );
    ctx.splitGroup.value = null;
    ctx.hiddenViewIds.value = new Set();
  }

  // --- Workspace reordering ----------------------------------------------

  async function reorderWorkspaces(orderedIds: string[]): Promise<void> {
    // Optimistic update — the IPC round-trip (including JSON persist + broadcast)
    // otherwise leaves the sidebar stale for long enough that users think the
    // drop didn't register and retry.
    const prevPayload = ctx.payload.value;
    const currentWorkspaces = (prevPayload as AnyApi)?.appState?.workspaces || [];
    if ((currentWorkspaces as AnyApi[]).length) {
      const byId = new Map((currentWorkspaces as AnyApi[]).map((w: AnyApi) => [w.id, w]));
      const reordered = orderedIds.map((id) => byId.get(id)).filter(Boolean);
      for (const w of currentWorkspaces as AnyApi[]) {
        if (!reordered.includes(w)) reordered.push(w);
      }
      ctx.payload.value = {
        ...(prevPayload as AnyApi),
        appState: { ...(prevPayload as AnyApi).appState, workspaces: reordered },
      } as StatePayload;
    }
    try {
      ctx.adoptPayload((await (ctx.getApi() as CallableTransport).reorderWorkspaces(orderedIds)) as StatePayload);
    } catch (err) {
      if (prevPayload) ctx.payload.value = prevPayload;
      throw err;
    }
  }

  /**
   * Remove the workspace from the sidebar without touching disk files.
   *
   * The escape hatch for orphan / leftover workspace entries: a previous
   * delete couldn't finish (locked files, partial worktree, manually
   * deleted directory) and the sidebar entry is now useless because the
   * workspace can't be activated. This skips the "delete from disk?"
   * second prompt the regular Delete flow asks, and forwards to the
   * backend with `deleteFromDisk: false` so any remaining files stay
   * exactly where they are. A persistent toast is still shown if the
   * backend reports a failure (e.g. IPC drops).
   *
   * NOTE: This does not persist a "do not re-add" marker. If the cwd
   * still exists and lives under a parent's `.strideterm/tree/`, the
   * worktree-discovery sweep in syncWorktrees will recreate the entry on
   * the next git poll. That case (dir exists but user wants it hidden)
   * is a separate feature; this action is built for the orphan case.
   */
  async function forceRemoveWorkspace(workspaceId: string): Promise<void> {
    const ws = (ctx.payload.value?.appState?.workspaces || []).find((w: AnyApi) => w.id === workspaceId);
    if (!ws) return;
    const wsName = formatWorkspaceDisplayName(ws as AnyApi) || (ws as AnyApi).name || "";
    const confirmed = await confirmInApp({
      title: "Remove workspace",
      message: `Remove "${wsName}" from the sidebar?\n\nFiles on disk are kept untouched.`,
      confirmLabel: "Remove",
      danger: true,
    });
    if (!confirmed) return;

    optimisticallyRemoveWorkspace(workspaceId, ws as AnyApi, wsName, {
      variant: "force-remove",
      deleteFromDisk: false,
      diskPath: "",
    });
  }

  return {
    confirmInApp,
    cleanupAzureClosedPullRequests,
    isAzureClosedPrCleanupBusy,
    reportAzureClosedPrCleanupFinished,
    reportAzureClosedPrCleanupRuns,
    reportOperationFinished,
    reportOperationRuns,
    reportAutomationRun,
    reportAutomationRuns,
    reportAutomationAgentChanges,
    subscribeReviewAgentPreparation,
    getReviewAgentPreparationResult,
    saveWorkspace,
    createWorkspaceGroup,
    setWorkspaceGroup,
    detachWorkspaceReview,
    confirmAndDetachWorkspaceReview,
    deleteWorkspace,
    forceRemoveWorkspace,
    closeTab,
    quickAddTab,
    quickAddTemplateTab,
    openSftpTab,
    getOrCreateSftpSource,
    openHostedTerminal,
    moveHostedTerminalToTab,
    pickLayout,
    disbandSplit,
    ctxRemoveFromGroup,
    ctxAddToGroup,
    swapInSplit,
    restartSession,
    reorderPanels,
    renameTab,
    renameJiraWorkspaceView,
    openJiraViewInOwnWorkspace,
    reorderJiraWorkspaceViews,
    createWorktree,
    reorderWorkspaces,
  };
}
