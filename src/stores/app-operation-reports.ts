import { REVIEW_PROVIDERS, reviewProviderInfo, type ReviewProviderId } from "../../electron/shared/review-providers.js";
import type { ShallowRef, ComputedRef } from "vue";
import type { StatePayload } from "../../electron/shared/types/state.js";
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
import {
  OPERATION_KIND_DEVELOPMENT_BATCH,
  OPERATION_KIND_ISSUE_DEVELOPMENT,
} from "../../electron/shared/issue-development.js";
import { OPERATION_KIND_JIRA_DEVELOPMENT } from "../../electron/shared/jira-development.js";
import { OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS } from "../../electron/shared/github-issue-attachments.js";
import { OPERATION_KIND_AGENT_HANDOFF, type AgentHandoffOutcome } from "../../electron/shared/agent-handoff.js";
import { OPERATION_KIND_WORKTREE_AGENT } from "../../electron/shared/worktree-agent.js";
import { describeAgentHandoff } from "../lib/agent-handoff-text.js";
import { useAgentHandoffStore } from "./agent-handoffs.js";
import type { isMobileNotificationClient, useNotificationStore } from "./notifications.js";
import { fireNotificationAlert } from "../composables/useNotificationSound.js";
import { automationAgentChangeSchema } from "../../electron/shared/automation-agent-change.js";
import {
  automationRunFinishedSchema,
  type AutomationRunFinished,
} from "../../electron/shared/automation-events-channel.js";

/** Display label of a review provider id; an unknown id is shown verbatim, never as Azure. */
function providerLabel(provider: unknown): string {
  return reviewProviderInfo(provider)?.label ?? String(provider || "review provider");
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
  if (operation.kind === OPERATION_KIND_WORKTREE_AGENT) {
    if ("error" in operation)
      return {
        title: "Worktree ready, agent not started",
        body: `The worktree was created, but the agent did not start: ${operation.error.message}`,
        failed: true,
      };
    return { title: "Agent started", body: "", failed: false };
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
  if (operation.kind === OPERATION_KIND_DEVELOPMENT_BATCH) {
    if ("error" in operation) return { title: "Issue batch interrupted", body: operation.error.message, failed: true };
    const result = operation.result;
    const failures = Array.isArray(result.failures) ? result.failures.map(String) : [];
    return {
      title: result.cancelled
        ? "Issue queue stopped"
        : failures.length
          ? "Some issues could not start"
          : "Issue batch finished",
      body: [
        `${result.submitted} of ${result.count} requests submitted. Check individual workspaces for implementation results.`,
        ...failures,
      ].join("\n"),
      failed: failures.length > 0,
    };
  }
  if (operation.kind === OPERATION_KIND_JIRA_DEVELOPMENT || operation.kind === OPERATION_KIND_ISSUE_DEVELOPMENT) {
    if ("error" in operation) {
      return { title: "Development could not be started", body: operation.error.message, failed: true };
    }
    const issueKey = String(operation.result.issueKey || "the issue");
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
          body: `${String(operation.result.agentName || "The agent")} started on ${issueKey}${operation.result.judge ? " with an independent Judge" : ""}.${copied}`,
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

/** What the reports need from the app store; the refs are read at call time. */
export interface OperationReportsCtx {
  payload: ShallowRef<StatePayload | null>;
  myActiveProfileId: ComputedRef<string | null>;
  /** Passed in, not imported: the notifications store imports `app.ts`, which leads back to this module. */
  useNotificationStore: typeof useNotificationStore;
  isMobileNotificationClient: typeof isMobileNotificationClient;
}

/** Turns finished operations, cleanup runs and automation events into Notification Center entries. */
export function createOperationReports(ctx: OperationReportsCtx) {
  const { useNotificationStore, isMobileNotificationClient } = ctx;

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
    // The Actions view reports the outcome, also after the user left it. A rejected command is a result here,
    // not an error, so the generic text below would call it finished.
    if (operation.kind === "github-actions-command" && !("error" in operation)) return;
    // The started agent is on screen; only a failed start is news.
    if (operation.kind === OPERATION_KIND_WORKTREE_AGENT && !("error" in operation)) return;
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

  return {
    reportAzureClosedPrCleanupFinished,
    reportAzureClosedPrCleanupRuns,
    reportOperationFinished,
    reportOperationRuns,
    reportAutomationRun,
    reportAutomationRuns,
    reportAutomationAgentChanges,
    subscribeReviewAgentPreparation,
    getReviewAgentPreparationResult,
  };
}
