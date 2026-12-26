import { createOperationRegistry } from "./operation-registry.js";
import path from "node:path";
import {
  OPERATION_FINISHED_CHANNEL,
  isGitHubDevelopmentOperation,
  OPERATION_KIND_REVIEW_AGENT_PREPARE,
  OPERATION_KIND_AUTOMATION_PROVISION,
} from "../shared/operation-events.js";
import { OPERATION_KIND_REVIEW_START } from "../shared/pull-request-review.js";
import { isReviewProviderId } from "../shared/review-providers.js";
import { buildExternalNotificationEvent } from "./notifications/external-notification-event.js";
import { recoverReviewPrActionResult } from "./review-git/pr-actions.js";
import { OPERATION_KIND_AGENT_HANDOFF, HANDOFF_DIR } from "../shared/agent-handoff.js";
import { OPERATION_KIND_DEVELOPMENT_BATCH, OPERATION_KIND_ISSUE_DEVELOPMENT } from "../shared/issue-development.js";
import { OPERATION_KIND_JIRA_DEVELOPMENT } from "../shared/jira-development.js";
import { createSessionId } from "./default-state.js";
import { OPERATION_KIND_GITHUB_MCP_DEVELOPMENT } from "../shared/internal-mcp.js";
import { OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS } from "../shared/github-issue-attachments.js";
import { OPERATION_KIND_PIPELINE_AGENT } from "../shared/pipeline-agent.js";
import { OPERATION_KIND_WORKTREE_AGENT } from "../shared/worktree-agent.js";
import { existsSync } from "node:fs";
import type { createRuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import type { createRuntimeModules } from "./runtime-modules.js";
import type { WorkspaceState, AppState } from "../shared/types/state.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

/** Values createRuntime creates after this point; each is read where the moved code reads it. */
export interface RuntimeOperationsLate {
  readonly taskService: {
    prepare(
      scope: import("./internal-mcp/task-service.js").InternalMcpScope,
      input: import("../shared/internal-mcp.js").InternalMcpPrepareInput,
    ): Promise<import("../shared/internal-mcp.js").InternalMcpPrepareResult>;
    start(
      scope: import("./internal-mcp/task-service.js").InternalMcpScope,
      input: import("../shared/internal-mcp.js").InternalMcpStartInput,
    ): Promise<Record<string, unknown>>;
    operationGet(
      scope: import("./internal-mcp/task-service.js").InternalMcpScope,
      operationId: string,
    ): Record<string, unknown>;
    taskList(
      scope: import("./internal-mcp/task-service.js").InternalMcpScope,
      query: { activeOnly?: boolean; parentWorkspaceId?: string; limit?: number; cursor?: string },
    ): { tasks: import("../shared/internal-mcp.js").InternalMcpTaskOverview[]; nextCursor: string | null };
    taskGet(
      scope: import("./internal-mcp/task-service.js").InternalMcpScope,
      query: { workspaceId: string; logCursor?: string; logLimit?: number },
    ): Promise<Record<string, unknown>>;
    companionCreate(
      scope: import("./internal-mcp/task-service.js").InternalMcpScope,
      sessionId: string,
      input: import("../shared/internal-mcp.js").InternalMcpCompanionCreateInput,
    ): Promise<Record<string, unknown>>;
    companionStart(
      scope: import("./internal-mcp/task-service.js").InternalMcpScope,
      sessionId: string,
      workspaceId: string,
    ): Promise<Record<string, unknown>>;
    companionPause(
      scope: import("./internal-mcp/task-service.js").InternalMcpScope,
      sessionId: string,
      workspaceId: string,
    ): Promise<Record<string, unknown>>;
    companionAnswer(
      scope: import("./internal-mcp/task-service.js").InternalMcpScope,
      sessionId: string,
      input: { workspaceId: string; questionIds: string[]; answer: string },
    ): Promise<Record<string, unknown>>;
    reconcile(
      record: import("./operation-registry.js").OperationRecord,
    ): Promise<
      | { status: "succeeded"; result: Record<string, unknown>; workspaceId?: string }
      | { status: "failed" | "interrupted"; error: { code: string; message: string }; workspaceId?: string }
    >;
    resolveParent: (scope: import("./internal-mcp/task-service.js").InternalMcpScope) => WorkspaceState;
    preparationCount(): number;
  };
}

export interface RuntimeOperationsCtx {
  late: RuntimeOperationsLate;
  userDataPath: string;
  shared: ReturnType<typeof createRuntimeSharedState>;
  broadcastState: ReturnType<typeof createRuntimePayload>["broadcastState"];
  worktreeTreePath: ReturnType<typeof createRuntimeModules>["worktreeTreePath"];
  getState: () => AppState;
}

/**
 * The operation registry and what a restart does with its records. createRuntime awaits
 * `operations.load(recoverOperation)` itself.
 */
export function createRuntimeOperations(ctx: RuntimeOperationsCtx) {
  const { late, userDataPath, shared, broadcastState, worktreeTreePath, getState } = ctx;
  /** The generic long-operation mechanism: accepted → answered at once → one result event. */
  const operations = createOperationRegistry({
    dir: path.join(userDataPath, "operations"),
    log,
    emitFinished: (event) => {
      if (event.kind !== "review-pr-inspect" && event.kind !== "review-pr-action-proposal") {
        shared.events.emit(OPERATION_FINISHED_CHANNEL, event);
      }
      if (
        event.kind === OPERATION_KIND_ISSUE_DEVELOPMENT ||
        event.kind === OPERATION_KIND_JIRA_DEVELOPMENT ||
        event.kind === OPERATION_KIND_GITHUB_MCP_DEVELOPMENT
      ) {
        const workspace = getState().workspaces.find(
          (w) => w.id === event.workspaceId && (w.profileId || "default") === event.profileId,
        );
        if (!workspace) return;
        const result = "result" in event ? event.result : undefined;
        const requestedSession = result?.sessionId ?? result?.agentRunId;
        const sessionId = typeof requestedSession === "string" ? requestedSession : "";
        const panel = workspace.panels.find((p) => createSessionId(workspace.id, p.id) === sessionId);
        const label = String(result?.issueKey || workspace.name);
        shared.externalNotificationEvents.emit(
          "event",
          buildExternalNotificationEvent({
            eventId: "development-" + event.operationId,
            dedupeKey: "development-" + event.operationId,
            profileId: event.profileId,
            workspaceId: workspace.id,
            workspaceName: workspace.name,
            ...(panel ? { sessionId, panelId: panel.id, tab: panel.title } : {}),
            kind: result ? "progress" : "error",
            title: result ? (panel ? "Agent started" : "Workspace ready") + " · " + label : "Check the issue workspace",
            detail: result
              ? panel
                ? "Open the agent to follow progress or answer questions."
                : "Open the prepared workspace."
              : "Setup stopped after creating the workspace. Open it for details.",
          }),
        );
        return;
      }
      // Only a failure reaches the phone: the worktree is there, but nobody is working in it.
      if (event.kind === OPERATION_KIND_WORKTREE_AGENT && "error" in event) {
        const workspace = getState().workspaces.find(
          (w) => w.id === event.workspaceId && (w.profileId || "default") === event.profileId,
        );
        if (!workspace) return;
        shared.externalNotificationEvents.emit(
          "event",
          buildExternalNotificationEvent({
            eventId: `worktree-agent:${event.operationId}`,
            dedupeKey: `worktree-agent:${event.operationId}`,
            profileId: event.profileId,
            workspaceId: workspace.id,
            workspaceName: workspace.name,
            kind: "error",
            title: "Agent did not start · " + workspace.name,
            detail: "The worktree is ready. Open the workspace to start the agent.",
          }),
        );
        return;
      }
      if (event.kind !== OPERATION_KIND_REVIEW_START) return;
      const record = operations.find(event.operationId);
      const provider = isReviewProviderId(record?.intent.provider) ? record.intent.provider : undefined;
      const prKey = String(record?.intent.prKey || "");
      const result = "result" in event ? event.result : undefined;
      const started = Boolean(result && result.launched === true);
      const agentName = String(result?.agentName || record?.artifacts.agentName || "");
      shared.externalNotificationEvents.emit(
        "event",
        buildExternalNotificationEvent({
          eventId: `review-start:${event.operationId}`,
          profileId: event.profileId,
          workspaceId: event.workspaceId || String(record?.artifacts.workspaceId || "review"),
          kind: "review",
          title: started ? "Basic review started" : "Basic review could not start",
          detail: started
            ? `${agentName || "Review agent"} started for ${prKey}.`
            : "error" in event
              ? event.error.message
              : "The review agent did not start.",
          ...(provider ? { provider } : {}),
          ...(prKey ? { prKey } : {}),
          operationId: event.operationId,
          reviewStatus: started ? "started" : "failed",
          ...(agentName ? { agentName } : {}),
        }),
      );
    },
    onChange: () => broadcastState(),
  });

  const recoverOperation: Parameters<typeof operations.load>[0] = async (record) => {
    const recoveredReviewAction = recoverReviewPrActionResult(record);
    if (recoveredReviewAction) return recoveredReviewAction;
    if (record.kind === OPERATION_KIND_AGENT_HANDOFF)
      return {
        status: "interrupted" as const,
        ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
        error: {
          code: "interrupted",
          classification: "interrupted" as const,
          message: `The runtime stopped during the handoff. Any files written so far are in ${HANDOFF_DIR} of the tab's folder; the next agent may not have been started.`,
        },
      };
    if (
      [OPERATION_KIND_ISSUE_DEVELOPMENT, OPERATION_KIND_JIRA_DEVELOPMENT, OPERATION_KIND_DEVELOPMENT_BATCH].includes(
        record.kind,
      )
    ) {
      return {
        status: "interrupted",
        workspaceId: record.workspaceId,
        error: {
          code: "interrupted",
          classification: "interrupted",
          message:
            record.kind === OPERATION_KIND_DEVELOPMENT_BATCH
              ? "The app stopped. Check the created workspaces before resubmitting remaining issues."
              : "The app stopped during development setup. Check for an existing branch workspace before trying again.",
        },
      };
    }
    if (record.kind === OPERATION_KIND_WORKTREE_AGENT)
      return {
        status: "interrupted" as const,
        workspaceId: String(record.intent.workspaceId || "") || undefined,
        error: {
          code: "interrupted",
          classification: "interrupted" as const,
          message: "The app stopped before the agent started. Start it in the worktree's workspace.",
        },
      };
    if (record.kind === OPERATION_KIND_GITHUB_MCP_DEVELOPMENT)
      return {
        status: "interrupted" as const,
        ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
        error: {
          code: "interrupted",
          classification: "interrupted" as const,
          message: record.workspaceId
            ? "The runtime stopped after the workspace was saved. Open it to check the agent or continue development; the agent was not restarted."
            : "The runtime stopped during the GitHub checkout. Run github_start_development again with the same settings to recover it.",
        },
      };
    return record.kind.startsWith("git.") ||
      record.kind.startsWith("github-actions-") ||
      record.kind === "github-pr-create" ||
      record.kind === OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS ||
      isGitHubDevelopmentOperation(record.kind) ||
      ["review-pr-action", "review-pr-action-proposal", "review-pr-inspect"].includes(record.kind)
      ? Promise.resolve({
          status: "interrupted" as const,
          ...(record.kind.startsWith("git.")
            ? { workspaceId: String(record.intent.workspaceId || "") || undefined }
            : isGitHubDevelopmentOperation(record.kind) && record.workspaceId
              ? { workspaceId: record.workspaceId }
              : {}),
          error: {
            code: "interrupted",
            ...(record.kind.startsWith("git.") ? { classification: "interrupted" as const } : {}),
            message: record.kind.startsWith("git.")
              ? "The runtime stopped during this Git operation. Check the repository state before retrying."
              : record.kind === "review-pr-action"
                ? "The runtime stopped while this provider action may have been applied. Inspect the pull request before retrying; it was not replayed."
                : record.kind.startsWith("github-actions-")
                  ? "The runtime stopped before confirming the GitHub Actions command. Check the run on GitHub."
                  : record.kind === "github-pr-create"
                    ? "The runtime stopped during pull request creation. Check the pull request on GitHub before retrying."
                    : record.kind === OPERATION_KIND_GITHUB_ISSUE_ATTACHMENTS
                      ? "The runtime stopped while attachments were being uploaded. Some may already be on the issue: check it on GitHub before retrying."
                      : isGitHubDevelopmentOperation(record.kind)
                        ? record.workspaceId
                          ? "The workspace was saved before the runtime stopped. Open it to check the agent or continue development."
                          : "The runtime stopped during the GitHub checkout. Repeat Start development with the same settings to recover it."
                        : "The runtime stopped before the pull request inspection finished. Request a fresh inspection.",
          },
        })
      : record.kind === OPERATION_KIND_REVIEW_AGENT_PREPARE
        ? Promise.resolve({
            status: "interrupted" as const,
            error: {
              code: "interrupted",
              classification: "interrupted",
              message: "The runtime stopped before the temporary review setup finished. Start setup again.",
            },
          })
        : record.kind === OPERATION_KIND_REVIEW_START
          ? Promise.resolve({
              status: "interrupted" as const,
              workspaceId: String(record.artifacts.workspaceId || "") || undefined,
              error: {
                code: "interrupted",
                classification: "interrupted",
                message:
                  "The runtime stopped before it could confirm that the review agent started. Retry to start a new review.",
              },
            })
          : record.kind === OPERATION_KIND_PIPELINE_AGENT
            ? Promise.resolve({
                status: "interrupted" as const,
                workspaceId: String(record.artifacts.workspaceId || "") || undefined,
                error: {
                  code: "interrupted",
                  classification: "interrupted",
                  message:
                    "The runtime stopped before the pipeline agent started. Any workspace it created is kept; start the agent again or open that workspace.",
                },
              })
            : record.kind === OPERATION_KIND_AUTOMATION_PROVISION
              ? Promise.resolve(
                  (() => {
                    const workspaceId = String(record.intent.workspaceId || "");
                    const repository = String(record.intent.repository || "");
                    const branch = String(record.intent.branch || "");
                    const worktree =
                      typeof record.artifacts.worktree === "string"
                        ? record.artifacts.worktree
                        : repository && branch
                          ? worktreeTreePath(repository, branch)
                          : "";
                    const workspace = getState().workspaces.find(
                      (item) =>
                        item.id === workspaceId &&
                        item.kind === "automation" &&
                        (item.profileId || "default") === record.profileId &&
                        item.automation?.parentWorkspaceId === record.originWorkspaceId &&
                        worktree &&
                        existsSync(worktree) &&
                        path.resolve(item.cwd) === path.resolve(worktree),
                    );
                    if (workspace)
                      return {
                        status: "succeeded" as const,
                        workspaceId,
                        result: { workspaceId, name: workspace.name, reconciled: true },
                      };
                    return {
                      status: "interrupted" as const,
                      error: {
                        code: "interrupted",
                        classification: "interrupted" as const,
                        message: `The runtime stopped before the automation workspace was created.${worktree && existsSync(worktree) ? ` A worktree may remain at ${worktree}.` : ""} Inspect the checkout before starting a new operation.`,
                      },
                    };
                  })(),
                )
              : late.taskService.reconcile(record);
  };

  const replayRecentReviewStartOutcomes = () => {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const profile of getState().profiles) {
      for (const record of operations.list(profile.id)) {
        if (record.kind !== OPERATION_KIND_REVIEW_START || !record.finishedAt || Date.parse(record.finishedAt) < cutoff)
          continue;
        const result = record.result || {};
        const started = record.status === "succeeded" && result.launched === true;
        const provider = isReviewProviderId(record.intent.provider) ? record.intent.provider : undefined;
        const prKey = String(record.intent.prKey || "");
        shared.externalNotificationEvents.emit(
          "event",
          buildExternalNotificationEvent({
            eventId: `review-start:${record.operationId}`,
            profileId: record.profileId,
            workspaceId: record.workspaceId || String(record.artifacts.workspaceId || "review"),
            kind: "review",
            title: started ? "Basic review started" : "Basic review could not start",
            detail: started
              ? `${String(result.agentName || "Review agent")} started for ${prKey}.`
              : record.error?.message || "The runtime stopped before the review agent started.",
            ...(provider ? { provider } : {}),
            ...(prKey ? { prKey } : {}),
            operationId: record.operationId,
            reviewStatus: started ? "started" : "failed",
            ...(result.agentName ? { agentName: String(result.agentName) } : {}),
          }),
        );
      }
    }
  };

  return {
    operations,
    recoverOperation,
    replayRecentReviewStartOutcomes,
  };
}
