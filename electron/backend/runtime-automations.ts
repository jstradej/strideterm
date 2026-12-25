import { buildExternalNotificationEvent } from "./notifications/external-notification-event.js";
import {
  planIssuePolling,
  planGitHubIssuePolling,
  repositoryIssuePollingProblems,
  GitHubIssuePoller,
  GitHubIssueCursorStore,
  RepositoryIssuePoller,
  IssueCursorStore,
} from "./automations/github-issue-poller.js";
import {
  planGitLabIssuePolling,
  type GitLabIssueCursor,
  type GitLabIssuePollTarget,
  gitLabIssuePollScope,
  gitLabIssueCursorSchema,
  gitLabIssuePollFailure,
} from "./automations/gitlab-issue-polling.js";
import { isRepositoryIssueEventKind } from "../shared/automation-events.js";
import { automationRunSummary, AutomationJournal } from "./automations/automation-journal.js";
import { AutomationCreateKeys } from "./automations/automation-create-keys.js";
import { rm, realpath } from "node:fs/promises";
import {
  automationSubjectLabel,
  AutomationEventRouter,
  drainAutomationEventQueue,
} from "./automations/automation-event-router.js";
import { REVIEW_PROVIDER_IDS, isReviewProviderId } from "../shared/review-providers.js";
import { existsSync } from "node:fs";
import type { AppState, NotificationSettings } from "../shared/types/state.js";
import { AutomationRunner } from "./automations/automation-runner.js";
import { parseAgentCommand } from "../shared/agent-ssh.js";
import { createSessionId, parseSessionId } from "./default-state.js";
import { updateTaskDescriptionFile } from "./agent-task-files.js";
import { swapTaskAgent } from "./task-agent-swap.js";
import { cloneSandboxHostCommands } from "../shared/sandbox.js";
import { randomUUID, createHash } from "node:crypto";
import { AUTOMATION_RUN_FINISHED_CHANNEL } from "../shared/automation-events-channel.js";
import { AutomationScheduler } from "./automations/automation-scheduler.js";
import { computeMinPollSeconds } from "./shared/runtime-provider-guards.js";
import path from "node:path";
import type { GitHubIssueCursor } from "./automations/github-issue-activity.js";
import { pollGiteaIssueActivity } from "./automations/gitea-issue-activity.js";
import { GiteaHttpError } from "./gitea-api.js";
import { ClientRequestError } from "./shared/client-request-error.js";
import { automationPollIntervalMs } from "./automations/automation-poll-interval.js";
import {
  AutomationDefinitions,
  assertAutomationParent,
  type AutomationActor,
  assertAutomationEventScope,
} from "./automations/automation-definitions.js";
import {
  automationCreateSchema,
  type AutomationDeleteRunsInput,
  automationDeleteRunsSchema,
} from "../shared/automation-api.js";
import { parseRemoteViewerId } from "./viewer-id.js";
import { automationStateSchema, MAX_AUTOMATIONS_PER_WORKSPACE } from "../shared/automation.js";
import { OPERATION_KIND_AUTOMATION_PROVISION } from "../shared/operation-events.js";
import { describeAgentAutomation, type AutomationAgentChanges } from "./automations/automation-agent-changes.js";
import { renderAutomationTerminalOutput } from "./automations/automation-terminal-output.js";
import { readAutomationResult } from "./automations/automation-result.js";
import type { TelegramManager } from "./telegram-manager.js";
import type { createRuntimeReviewStart } from "./runtime-review-start.js";
import type { createRuntimeTerminalIo } from "./runtime-terminal-io.js";
import type { createRuntimeProviderManagers } from "./runtime-provider-managers.js";
import type { RuntimeDependencies } from "./runtime-context.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import type { createOperationRegistry } from "./operation-registry.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeAutomationsLate {
  readonly operations: ReturnType<typeof createOperationRegistry>;
  readonly returnObj: Untyped;
}

export interface RuntimeAutomationsCtx {
  late: RuntimeAutomationsLate;
  getState: () => AppState;
  shared: RuntimeSharedState;
  automationAgentChanges: AutomationAgentChanges;
  broadcastState: () => void;
  telegramManager: TelegramManager;
  resolveProfileDisplayName: (profileId: string | undefined) => string;
  automationJournal: AutomationJournal;
  providerConnectionsFromSettings: ReturnType<typeof createRuntimeProviderManagers>["providerConnectionsFromSettings"];
  store: Untyped;
  terminalReplay: ReturnType<typeof createRuntimeTerminalIo>["terminalReplay"];
  sessions: Untyped;
  getNotificationConfig: (state?: AppState) => NotificationSettings;
  getSessionSignal: Untyped;
  markSessionPromptInjected: (sessionId: string) => void;
  currentPullRequest: ReturnType<typeof createRuntimeReviewStart>["currentPullRequest"];
  startPullRequestReview: ReturnType<typeof createRuntimeReviewStart>["startPullRequestReview"];
  reviewBridgeStore: Untyped;
  assertNoConflictingActiveTask: (
    state: Untyped,
    intendedCwd: string,
    callerProfileId: string,
    selfWorkspaceId?: string | null,
  ) => void;
  taskRunner: AgentTaskRunner;
  startTaskWithAgents: (workspaceId: string, shouldStart?: () => Promise<boolean>) => Promise<Untyped>;
  ACTIVE_TASK_STATES: ReadonlySet<string>;
  github: Untyped;
  credentialStore: Untyped;
  userDataPath: string;
  automationEventBus: ReturnType<typeof createRuntimeProviderManagers>["automationEventBus"];
  gitlab: Untyped;
  gitea: ReturnType<typeof createRuntimeProviderManagers>["gitea"];
  getGiteaSettings: (state?: AppState) => AppState["settings"]["integrations"]["gitea"];
  assertWorkspaceInViewerProfile: (workspaceId: string, windowId: string | undefined) => void;
  syncJiraPolling: () => Promise<void>;
  dependencies: RuntimeDependencies;
  resolveWorktreeRepoPath: (project: { cwd?: string; gitRoots?: string[] }, rootPath?: string) => string;
  execFileTextImpl: (...args: Untyped[]) => Untyped;
  withWorktreeMutationLock: <T>(operation: () => Promise<T>) => Promise<T>;
  ensureWorktree: (
    repoPath: string,
    branchOrName: string,
    {
      richErrorHandling,
      baseCommit,
      requireNewBranch,
    }?: { richErrorHandling?: boolean; baseCommit?: string; requireNewBranch?: boolean },
  ) => Promise<string>;
  getPayload: ReturnType<typeof createRuntimePayload>["getPayload"];
}
/** The journal of automation runs, with the removal of old run files and the transition log. */
export function createAutomationJournal(ctx: {
  userDataPath: string;
  broadcastState: () => void;
  getState: () => AppState;
}) {
  const { userDataPath, broadcastState, getState } = ctx;
  return new AutomationJournal(
    path.join(userDataPath, "automations"),
    (message) => log.warn(message),
    broadcastState,
    async (workspaceId, runs) => {
      const workspace = getState().workspaces.find((item) => item.id === workspaceId && item.kind === "automation");
      if (!workspace?.cwd || !/^[A-Za-z0-9_-]+$/u.test(workspaceId)) return;
      const root = await realpath(workspace.cwd).catch(() => "");
      const runsDir = await realpath(path.join(workspace.cwd, ".strideterm", "automations", workspaceId, "runs")).catch(
        () => "",
      );
      if (!root || !runsDir) return;
      const relative = path.relative(root, runsDir);
      if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return;
      for (const run of runs) {
        if (!/^[A-Za-z0-9_-]+$/u.test(run.runId)) continue;
        await rm(path.join(runsDir, run.runId), {
          recursive: true,
          force: true,
        }).catch((error) =>
          log.warn("old automation run files could not be removed", {
            workspaceId,
            runId: run.runId,
            error: error instanceof Error ? error.name : "error",
          }),
        );
      }
    },
    (workspaceId, run) => {
      const fields = {
        workspaceId,
        runId: run.runId,
        trigger: run.trigger.type,
        state: run.state,
        reason: run.reason,
        exitCode: run.exitCode,
      };
      if (["failed", "timed-out", "interrupted"].includes(run.state)) log.warn("automation run transition", fields);
      else log.info("automation run transition", fields);
    },
  );
}

/** The automation creation history; a key counts while its automation workspace still exists. */
export function createAutomationCreateKeys(ctx: { userDataPath: string; getState: () => AppState }) {
  const { userDataPath, getState } = ctx;
  return new AutomationCreateKeys(path.join(userDataPath, "automation-create-keys.json"), (item) =>
    getState().workspaces.some(
      (workspace) =>
        workspace.id === item.workspaceId &&
        workspace.kind === "automation" &&
        (workspace.profileId || "default") === item.profileId &&
        workspace.automation?.parentWorkspaceId === item.parentId,
    ),
  );
}

export function createRuntimeAutomations(ctx: RuntimeAutomationsCtx) {
  const {
    late,
    getState,
    shared,
    automationAgentChanges,
    broadcastState,
    telegramManager,
    resolveProfileDisplayName,
    automationJournal,
    providerConnectionsFromSettings,
    store,
    terminalReplay,
    sessions,
    getNotificationConfig,
    getSessionSignal,
    markSessionPromptInjected,
    currentPullRequest,
    startPullRequestReview,
    reviewBridgeStore,
    assertNoConflictingActiveTask,
    taskRunner,
    startTaskWithAgents,
    ACTIVE_TASK_STATES,
    github,
    credentialStore,
    userDataPath,
    automationEventBus,
    gitlab,
    gitea,
    getGiteaSettings,
    assertWorkspaceInViewerProfile,
    syncJiraPolling,
    dependencies,
    resolveWorktreeRepoPath,
    execFileTextImpl,
    withWorktreeMutationLock,
    ensureWorktree,
    getPayload,
  } = ctx;
  const automationEnabledStates = new Map(
    getState()
      .workspaces.filter((item) => item.kind === "automation" && item.automation)
      .map((item) => [item.id, item.automation!.enabled]),
  );
  shared.reportAutomationDisableTransitions = () => {
    const present = new Set<string>();
    for (const workspace of getState().workspaces) {
      const definition = workspace.automation;
      if (workspace.kind !== "automation" || !definition) continue;
      present.add(workspace.id);
      const previous = automationEnabledStates.get(workspace.id);
      automationEnabledStates.set(workspace.id, definition.enabled);
      if (
        previous !== true ||
        definition.enabled ||
        !["parent-removed", "profile-removed", "cwd-missing", "invalid-definition"].includes(
          definition.disabledReason || "",
        )
      )
        continue;
      const profileId = workspace.profileId || "default";
      const reason = definition.disabledReason || "user";
      const eventId = `automation-disabled:${workspace.id}:${definition.updatedAt}`;
      void automationAgentChanges
        .append({
          workspaceId: workspace.id,
          profileId,
          workspaceName: workspace.name,
          source: "system",
          action: "disabled",
          summary: `Disabled: ${reason}`,
        })
        .then(() => broadcastState())
        .catch((error) =>
          log.warn("automation disable notification could not be saved", {
            workspaceId: workspace.id,
            error: error instanceof Error ? error.name : "error",
          }),
        );
      shared.externalNotificationEvents.emit(
        "event",
        buildExternalNotificationEvent({
          eventId,
          dedupeKey: eventId,
          profileId,
          workspaceId: workspace.id,
          kind: "error",
          urgency: "normal",
          title: "Automation disabled",
          detail: `${workspace.name}: ${reason}`,
          workspaceName: workspace.name,
        }),
      );
      void telegramManager
        .forwardAlert({
          alertId: eventId,
          workspaceId: workspace.id,
          panelId: "",
          workspaceName: workspace.name,
          panelTitle: "Automation",
          kind: "automation",
          urgency: "normal",
          title: "Automation disabled",
          detail: reason,
          workspaceProfileId: profileId,
          workspaceProfileName: resolveProfileDisplayName(profileId),
        })
        .catch((error: unknown) =>
          log.warn("automation disable notification could not be forwarded", {
            workspaceId: workspace.id,
            error: error instanceof Error ? error.name : "error",
          }),
        );
    }
    for (const id of automationEnabledStates.keys()) if (!present.has(id)) automationEnabledStates.delete(id);
  };
  shared.automationsSnapshot = () => {
    const state = getState();
    const giteaPlan = planIssuePolling(state, "gitea");
    const githubIssuePlan = planGitHubIssuePolling(state);
    const gitlabIssuePlan = planGitLabIssuePolling(state);
    const issuePollingProblems = (workspace: (typeof state.workspaces)[number]) => {
      const trigger = workspace.automation?.trigger;
      if (trigger?.type !== "event" || !trigger.kinds.some(isRepositoryIssueEventKind)) return [];
      if (trigger.source === "github")
        return repositoryIssuePollingProblems(workspace, githubIssuePlan, shared.githubIssuePollHealth());
      if (trigger.source === "gitlab")
        return repositoryIssuePollingProblems(workspace, gitlabIssuePlan, shared.gitlabIssuePollHealth());
      if (trigger.source === "gitea")
        return repositoryIssuePollingProblems(workspace, giteaPlan, shared.giteaIssuePollHealth());
      return [];
    };
    const byWorkspaceId: Record<string, unknown> = {};
    const recentRuns: Array<Record<string, unknown>> = [];
    const cutoff = Date.now() - 24 * 60 * 60_000;
    for (const workspace of state.workspaces) {
      if (workspace.kind !== "automation" || !workspace.automation) continue;
      const journal = automationJournal.peek(workspace.id);
      const pollingProblems = workspace.automation.enabled ? issuePollingProblems(workspace) : [];
      const runs = journal?.runs || [];
      const currentRun =
        [...runs].reverse().find((run) => ["starting", "running", "awaiting-user"].includes(run.state)) || null;
      const lastRun =
        [...runs].reverse().find((run) => !["starting", "running", "awaiting-user"].includes(run.state)) || null;
      byWorkspaceId[workspace.id] = {
        state: currentRun?.state || (workspace.automation.enabled ? "idle" : "disabled"),
        nextRunAt: journal?.nextRunAt || null,
        currentRun: currentRun ? automationRunSummary(currentRun) : null,
        pending:
          journal?.pendingEvents.map((item) => ({
            subject: item.subject,
            label: automationSubjectLabel(item.subject, item.events),
            eventCount: item.events.length,
          })) || [],
        lastRun: lastRun ? automationRunSummary(lastRun) : null,
        ...(pollingProblems.length ? { issuePolling: pollingProblems } : {}),
      };
      for (const run of runs) {
        if (!run.finishedAt || run.state === "skipped" || Date.parse(run.finishedAt) < cutoff) continue;
        recentRuns.push({
          workspaceId: workspace.id,
          profileId: workspace.profileId || "default",
          runId: run.runId,
          state: run.state,
          reason: run.reason,
          resultExcerpt: run.resultExcerpt,
          ...(run.runId === lastRun?.runId && workspace.automation.disabledReason === "failures"
            ? { disabledReason: "failures" }
            : {}),
          finishedAt: run.finishedAt,
        });
      }
    }
    const integrations = state.settings.integrations;
    const connections = [
      ...REVIEW_PROVIDER_IDS.flatMap((provider) =>
        providerConnectionsFromSettings(integrations, provider).map((connection) => ({
          id: connection.id,
          label: (connection as { label?: string }).label || connection.id,
          profileId: connection.profileId || "default",
          source: provider,
        })),
      ),
      ...integrations.jira.connections.map((connection) => ({
        id: connection.id,
        label: connection.label,
        profileId: connection.profileId || "default",
        source: "jira" as const,
      })),
    ];
    const queries = integrations.jira.queries.map((query) => ({
      id: query.id,
      name: query.name,
      profileId: query.profileId || "default",
      connectionId: query.connectionId,
    }));
    return {
      paused: state.settings.automations.paused,
      byWorkspaceId,
      recentRuns,
      recentAgentChanges: automationAgentChanges.snapshot(),
      connections,
      queries,
    };
  };
  const liveAutomation = (workspaceId: string) => {
    const state = getState();
    const workspace = state.workspaces.find((item) => item.id === workspaceId && item.kind === "automation");
    const definition = workspace?.automation;
    if (!workspace || !definition || !workspace.cwd || !existsSync(workspace.cwd)) return null;
    const profileId = workspace.profileId || "default";
    const parent = state.workspaces.find((item) => item.id === definition.parentWorkspaceId);
    if (
      !parent ||
      (parent.profileId || "default") !== profileId ||
      !state.profiles.some((profile) => profile.id === profileId)
    )
      return null;
    return { cwd: workspace.cwd, automation: definition };
  };
  const reportAutomationError = (workspaceId: string, error: unknown) =>
    log.warn("automation action failed", {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
  let automationRouter: AutomationEventRouter;
  const drainAutomationEvents = async (workspaceId: string): Promise<void> => {
    if (!shared.automationRunner || getState().settings.automations.paused) return;
    const workspace = liveAutomation(workspaceId);
    if (!workspace?.automation.enabled || workspace.automation.trigger.type !== "event") return;
    await drainAutomationEventQueue(automationJournal, shared.automationRunner, workspaceId, reportAutomationError);
  };
  const stopAutomationRuns = async (workspaceId: string): Promise<void> => {
    const state = await automationJournal.read(workspaceId);
    for (const run of state.runs) {
      if (["starting", "running", "awaiting-user"].includes(run.state))
        await shared.automationRunner?.stop(workspaceId, run.runId);
    }
  };
  const disableCompletedOnce = async (workspaceId: string, slot: string | undefined): Promise<void> => {
    if (!slot) return;
    await store.mutate((draft: AppState) => {
      const definition = draft.workspaces.find((item) => item.id === workspaceId)?.automation;
      if (
        definition?.enabled &&
        definition.trigger.type === "schedule" &&
        definition.trigger.kind === "once" &&
        Date.parse(definition.trigger.at) === Date.parse(slot)
      ) {
        definition.enabled = false;
        definition.enabledAt = null;
        definition.disabledReason = "once-fired";
        definition.updatedAt = new Date(
          Math.max(Date.now(), (Date.parse(definition.updatedAt) || 0) + 1),
        ).toISOString();
      }
    });
  };
  const reusedAutomationTasks = new Set<string>();
  const automationTaskVersions = new Map<string, string>();
  shared.automationRunner = new AutomationRunner({
    journal: automationJournal,
    getWorkspace: liveAutomation,
    isPaused: () => getState().settings.automations.paused,
    sessionOutput: (sessionId) => terminalReplay.snapshot(sessionId).data,
    sessionSize: (sessionId) => sessions.sessions.get(sessionId),
    fallbackQuietMs: () => getNotificationConfig(getState()).agentQuietMs,
    restartAgent: async (workspaceId, initialPrompt, registerSession) => {
      const workspace = getState().workspaces.find((item) => item.id === workspaceId && item.kind === "automation");
      const panel = workspace?.panels.find((item) => item.command !== "__automation-dashboard__");
      const parsed = panel && !panel.launch ? parseAgentCommand(panel.command) : null;
      if (!workspace || !panel || !parsed) throw new Error("Automation agent panel is unavailable");
      const sessionId = createSessionId(workspaceId, panel.id);
      const pendingPrompt = {
        prompt: initialPrompt,
        agentName: parsed.provider,
        executable: parsed.executable,
      };
      try {
        await registerSession(sessionId);
        shared.pendingAgentInitialPrompt.set(sessionId, pendingPrompt);
        sessions.syncWithState(getState());
        // A background profile may never have created an attention signal through a window.
        // Establish it after synchronizing sessions and before spawn so an immediate question can be delivered.
        getSessionSignal(sessionId, workspace, panel);
        markSessionPromptInjected(sessionId);
        shared.automationRestartingSessions.set(sessionId, pendingPrompt);
        const session = await sessions.restartSession(getState, sessionId);
        if (!session || session.status !== "running") throw new Error("Automation agent failed to start");
        if (shared.automationRunner?.ownsSession(sessionId)) {
          getSessionSignal(sessionId, workspace, panel);
          markSessionPromptInjected(sessionId);
        }
        return sessionId;
      } finally {
        if (shared.automationRestartingSessions.get(sessionId) === pendingPrompt)
          shared.automationRestartingSessions.delete(sessionId);
        if (shared.pendingAgentInitialPrompt.get(sessionId) === pendingPrompt)
          shared.pendingAgentInitialPrompt.delete(sessionId);
      }
    },
    stopSession: async (sessionId) => {
      sessions.removeSession(sessionId);
    },
    sessionRegistered: (sessionId) => {
      if (shared.automationSandboxRequests.get(sessionId)?.size)
        void shared.automationRunner
          ?.setDialog(sessionId, true, "sandbox")
          .catch((error) => reportAutomationError(sessionId, error));
    },
    review: {
      start: async ({ workspaceId, runId, prompt, events: reviewEvents, assertActive, registerSession }) => {
        const workspace = getState().workspaces.find((item) => item.id === workspaceId && item.kind === "automation");
        if (!workspace?.automation || workspace.automation.executor.type !== "agent")
          throw new Error("Review agent is unavailable");
        const event = [...reviewEvents].reverse().find((item) => {
          const value = item as import("../shared/automation-events.js").AutomationEvent;
          return (
            value?.pr &&
            !value.pr.draft &&
            ["pr-new", "pr-ready", "pr-source-updated"].includes(value.kind) &&
            isReviewProviderId(value.source) &&
            value.profileId === (workspace.profileId || "default")
          );
        }) as import("../shared/automation-events.js").AutomationEvent | undefined;
        if (!event?.pr || !isReviewProviderId(event.source))
          throw new Error("Review requires an open pull request event");
        const pr = currentPullRequest(event.source, event.pr.prKey);
        if (!pr || String(pr.connectionId || "") !== event.connectionId)
          throw new Error("Pull request connection changed");
        const started = await startPullRequestReview(
          { provider: event.source, prKey: event.pr.prKey, idempotencyKey: `automation-${runId}` },
          undefined,
          workspace.profileId || "default",
          {
            workspaceId,
            runId,
            prompt,
            providerId: workspace.automation.executor.agent.providerId,
            expectedHead: event.pr.headSha,
            events: reviewEvents,
            assertActive,
            registerSession,
          },
        );
        for (;;) {
          const operation = late.operations.find(started.operationId);
          if (!operation) throw new Error("Review operation is unavailable");
          if (operation.status === "succeeded") return;
          if (operation.status === "failed" || operation.status === "interrupted")
            throw new Error(operation.error?.message || "Review failed to start");
          await assertActive();
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      },
      result: (_workspaceId, runId, reviewWorkspaceId) => {
        const review = getState().workspaces.find((item) => item.id === reviewWorkspaceId)?.review;
        const context = review?.prKey ? reviewBridgeStore.getPullRequestContext?.(review.prKey) : null;
        if (!context) return undefined;
        const count = context.drafts.filter(
          (draft: { status?: unknown; authorAgent?: unknown }) =>
            draft.status === "draft" && draft.authorAgent === `automation:${runId}`,
        ).length;
        return `${count} review draft${count === 1 ? "" : "s"} created.`;
      },
    },
    task: {
      conflicts: (workspaceId) => {
        const workspace = getState().workspaces.find((item) => item.id === workspaceId);
        if (!workspace) return true;
        try {
          assertNoConflictingActiveTask(getState(), workspace.cwd, workspace.profileId || "default");
          return false;
        } catch {
          return true;
        }
      },
      create: async (workspaceId, promptFile, runId) => {
        const workspace = getState().workspaces.find((item) => item.id === workspaceId && item.kind === "automation");
        const definition = workspace?.automation;
        if (!workspace || !definition?.enabled || definition.executor.type !== "task")
          throw new Error("Automation task is unavailable");
        const reserveTask = async (taskWorkspaceId: string) => {
          const reserved = await automationJournal.update(workspaceId, (state) => {
            const run = state.runs.find((item) => item.runId === runId);
            if (run?.state !== "starting") return false;
            run.taskWorkspaceId = taskWorkspaceId;
            return true;
          });
          if (!reserved) throw new Error("Automation task was stopped");
        };
        if (workspace.sandboxEnabled) {
          const journal = await automationJournal.read(workspaceId);
          const priorId = [...journal.runs].reverse().find((run) => run.taskWorkspaceId)?.taskWorkspaceId;
          const prior = getState().workspaces.find((item) => item.id === priorId && item.kind === "task");
          if (
            prior?.task &&
            prior.task.parentWorkspaceId === workspaceId &&
            prior.cwd === workspace.cwd &&
            (prior.profileId || "default") === (workspace.profileId || "default") &&
            prior.sandboxEnabled &&
            ["idle", "paused", "completed", "failed"].includes(prior.task.state)
          ) {
            await reserveTask(prior.id);
            if (!(await taskRunner.resetTask(prior.id, { includeIdle: true })))
              throw new Error("The previous isolated task could not be reset");
            const afterReset = getState();
            const currentAutomation = afterReset.workspaces.find(
              (item) => item.id === workspaceId && item.kind === "automation",
            );
            const currentTask = afterReset.workspaces.find((item) => item.id === prior.id && item.kind === "task");
            if (
              !currentAutomation?.automation?.enabled ||
              currentAutomation.automation.updatedAt !== definition.updatedAt ||
              currentAutomation.cwd !== prior.cwd ||
              !currentTask?.task ||
              currentTask.task.parentWorkspaceId !== workspaceId ||
              currentTask.task.taskId !== prior.task.taskId ||
              currentTask.task.state !== "idle" ||
              currentTask.cwd !== prior.cwd ||
              (currentTask.profileId || "default") !== (currentAutomation.profileId || "default")
            )
              throw new Error("Automation changed while resetting its task");
            const description = `Read \`${promptFile}\` and follow the instructions in it now.`;
            await updateTaskDescriptionFile(prior.cwd, prior.task.taskId, description, log);
            const worker = definition.executor.worker;
            const judge = definition.executor.judge;
            await store.mutate((draft: AppState) => {
              const parent = draft.workspaces.find((item) => item.id === workspaceId && item.kind === "automation");
              const task = draft.workspaces.find((item) => item.id === prior.id && item.kind === "task");
              if (
                !parent?.automation?.enabled ||
                parent.automation.updatedAt !== definition.updatedAt ||
                parent.cwd !== prior.cwd ||
                !task?.task ||
                task.task.parentWorkspaceId !== workspaceId ||
                task.task.state !== "idle" ||
                (task.profileId || "default") !== (parent.profileId || "default")
              )
                throw new Error("Automation changed while resetting its task");
              if (
                !task.panels.some((panel) => panel.id === task.task!.workerPanelId) ||
                !task.panels.some((panel) => panel.id === task.task!.judgePanelId)
              )
                throw new Error("The previous task panels are unavailable");
              task.task.description = description;
              task.task.maxRounds =
                definition.executor.type === "task" ? definition.executor.maxRounds : task.task.maxRounds;
              swapTaskAgent(task, "worker", worker);
              swapTaskAgent(task, "judge", judge);
              task.jiraMcpEnabled = parent.jiraMcpEnabled === true;
              task.githubMcpEnabled = parent.githubMcpEnabled === true;
              task.gitlabMcpEnabled = parent.gitlabMcpEnabled === true;
              task.giteaMcpEnabled = parent.giteaMcpEnabled === true;
              task.sandboxEnabled = true;
              task.sandboxHostCommands = cloneSandboxHostCommands(parent.sandboxHostCommands);
            });
            sessions.syncWithState(getState());
            reusedAutomationTasks.add(prior.id);
            automationTaskVersions.set(prior.id, definition.updatedAt);
            return prior.id;
          }
        }
        const reservedIds = { workspaceId: `workspace-${randomUUID()}`, taskId: randomUUID() };
        await reserveTask(reservedIds.workspaceId);
        const result = await late.returnObj.createTaskWorkspace(
          {
            cwd: workspace.cwd,
            parentWorkspaceId: workspaceId,
            description: `Read \`${promptFile}\` and follow the instructions in it now.`,
            workerProvider: definition.executor.worker,
            judgeProvider: definition.executor.judge,
            maxRounds: definition.executor.maxRounds,
            useWorktree: false,
            activate: false,
            isolated: workspace.sandboxEnabled === true,
          },
          undefined,
          {
            reservedIds,
            jiraMcpEnabled: workspace.jiraMcpEnabled === true,
            githubMcpEnabled: workspace.githubMcpEnabled === true,
            gitlabMcpEnabled: workspace.gitlabMcpEnabled === true,
            giteaMcpEnabled: workspace.giteaMcpEnabled === true,
            automationParent: {
              id: workspaceId,
              profileId: workspace.profileId || "default",
              cwd: workspace.cwd,
              updatedAt: definition.updatedAt,
            },
          },
        );
        if (!result?.workspaceId) throw new Error("Task workspace could not be created");
        automationTaskVersions.set(result.workspaceId, definition.updatedAt);
        return result.workspaceId;
      },
      start: async (taskWorkspaceId) => {
        const task = getState().workspaces.find((item) => item.id === taskWorkspaceId);
        const parentId = task?.task?.parentWorkspaceId;
        const expectedVersion = automationTaskVersions.get(taskWorkspaceId);
        automationTaskVersions.delete(taskWorkspaceId);
        const shouldStart = async () => {
          const current = parentId ? liveAutomation(parentId) : null;
          if (
            !parentId ||
            !current?.automation.enabled ||
            current.automation.updatedAt !== expectedVersion ||
            getState().settings.automations.paused
          )
            return false;
          return (await automationJournal.read(parentId)).runs.some(
            (run) => run.taskWorkspaceId === taskWorkspaceId && run.state === "running",
          );
        };
        const reused = reusedAutomationTasks.delete(taskWorkspaceId);
        const restartedSessions: string[] = [];
        try {
          if (reused) {
            if (!task?.task) throw new Error("The previous task is unavailable");
            for (const panelId of [task.task.workerPanelId, task.task.judgePanelId]) {
              if (!(await shouldStart())) throw new Error("Automation task was stopped");
              const sessionId = createSessionId(taskWorkspaceId, panelId);
              const session = await sessions.restartSession(getState, sessionId);
              restartedSessions.push(sessionId);
              if (!session || session.status !== "running") throw new Error("Automation task agent could not start");
              if (!(await shouldStart())) throw new Error("Automation task was stopped");
            }
          }
          const result = await startTaskWithAgents(taskWorkspaceId, shouldStart);
          if (!result.ok) throw new Error("Automation task did not start");
        } catch (error) {
          for (const sessionId of restartedSessions) sessions.removeSession(sessionId);
          throw error;
        }
      },
      pause: async (taskWorkspaceId) => {
        reusedAutomationTasks.delete(taskWorkspaceId);
        automationTaskVersions.delete(taskWorkspaceId);
        taskRunner.pauseTask(taskWorkspaceId);
      },
      result: (taskWorkspaceId) => {
        const task = getState().workspaces.find((item) => item.id === taskWorkspaceId)?.task;
        const last = task?.rounds?.at(-1);
        return last?.judgeVerdict || last?.verdict?.reason || undefined;
      },
    },
    disableForFailures: async (workspaceId) => {
      await store.mutate((draft: AppState) => {
        const definition = draft.workspaces.find((item) => item.id === workspaceId)?.automation;
        if (definition) {
          definition.enabled = false;
          definition.enabledAt = null;
          definition.disabledReason = "failures";
          definition.updatedAt = new Date(
            Math.max(Date.now(), (Date.parse(definition.updatedAt) || 0) + 1),
          ).toISOString();
        }
      });
    },
    finished: (workspaceId, run) => {
      if (run.sessionId) shared.automationSandboxRequests.delete(run.sessionId);
      if (run.taskWorkspaceId)
        for (const sessionId of shared.automationSandboxRequests.keys())
          if (parseSessionId(sessionId)?.workspaceId === run.taskWorkspaceId)
            shared.automationSandboxRequests.delete(sessionId);
      const workspace = getState().workspaces.find((item) => item.id === workspaceId);
      const profileId = workspace?.profileId || "default";
      const disabledForFailures = workspace?.automation?.disabledReason === "failures";
      shared.events.emit(AUTOMATION_RUN_FINISHED_CHANNEL, {
        workspaceId,
        runId: run.runId,
        profileId,
        state: run.state,
        reason: run.reason,
        resultExcerpt: run.resultExcerpt,
        ...(disabledForFailures ? { disabledReason: "failures" } : {}),
      });
      if (workspace && ["succeeded", "failed", "timed-out", "stopped", "interrupted"].includes(run.state)) {
        const failed = ["failed", "timed-out", "interrupted"].includes(run.state);
        void telegramManager
          .forwardAlert({
            alertId: `automation:${run.runId}`,
            workspaceId,
            panelId: "",
            workspaceName: workspace.name,
            panelTitle: "Automation",
            kind: "automation",
            urgency: failed ? "urgent" : "normal",
            title: run.state === "succeeded" ? "Automation completed" : `Automation ${run.state}`,
            detail: disabledForFailures
              ? "Automation disabled after repeated failures."
              : run.resultExcerpt || run.reason || workspace.name,
            workspaceProfileId: profileId,
            workspaceProfileName: resolveProfileDisplayName(profileId),
          })
          .catch((error: unknown) => reportAutomationError(workspaceId, error));
        shared.externalNotificationEvents.emit(
          "event",
          buildExternalNotificationEvent({
            eventId: `automation:${run.runId}`,
            dedupeKey: `automation:${run.runId}`,
            profileId,
            workspaceId,
            kind: failed ? "error" : "completed",
            urgency: failed ? "urgent" : "normal",
            title: run.state === "succeeded" ? "Automation completed" : `Automation ${run.state}`,
            detail: disabledForFailures
              ? "Automation disabled after repeated failures."
              : run.resultExcerpt || run.reason || workspace.name,
            workspaceName: workspace.name,
          }),
        );
      }
      void (async () => {
        if (run.trigger.type === "schedule") await disableCompletedOnce(workspaceId, run.trigger.slot);
        if (run.state === "succeeded" && run.taskWorkspaceId) {
          const journal = await automationJournal.read(workspaceId);
          const finishedTasks = [
            ...new Set(
              journal.runs
                .filter((item) => item.taskWorkspaceId && item.state === "succeeded")
                .map((item) => item.taskWorkspaceId!),
            ),
          ];
          for (const oldId of finishedTasks.slice(0, Math.max(0, finishedTasks.length - 3))) {
            if (oldId === run.taskWorkspaceId) continue;
            const task = getState().workspaces.find((item) => item.id === oldId);
            if (
              task?.kind === "task" &&
              task.task?.parentWorkspaceId === workspaceId &&
              !ACTIVE_TASK_STATES.has(task.task.state)
            ) {
              await late.returnObj.deleteWorkspace(task.id, { skipGitRefresh: true });
            }
          }
        }
        broadcastState();
        await drainAutomationEvents(workspaceId);
        await shared.automationScheduler.refresh();
      })().catch((error) => reportAutomationError(workspaceId, error));
    },
    error: reportAutomationError,
  });
  shared.automationScheduler = new AutomationScheduler({
    journal: automationJournal,
    schedules: () => ({
      paused: getState().settings.automations.paused,
      entries: getState().workspaces.flatMap((workspace) => {
        const definition = workspace.automation;
        return workspace.kind === "automation" &&
          definition?.enabled &&
          definition.trigger.type === "schedule" &&
          definition.location === "automation" &&
          liveAutomation(workspace.id)
          ? [{ workspaceId: workspace.id, trigger: definition.trigger, catchUp: definition.policy.catchUp }]
          : [];
      }),
    }),
    fire: async (workspaceId, slot, assertCurrent) => {
      const runId = await shared.automationRunner!.fire(
        workspaceId,
        { type: "schedule", slot },
        undefined,
        undefined,
        assertCurrent,
      );
      const run = automationJournal.peek(workspaceId)?.runs.find((item) => item.runId === runId);
      if (run?.state === "skipped") await disableCompletedOnce(workspaceId, slot);
    },
    missed: async (workspaceId, slot, assertCurrent) => {
      const at = new Date().toISOString();
      await automationJournal.update(workspaceId, (state) => {
        assertCurrent?.();
        state.runs.push({
          runId: randomUUID(),
          trigger: { type: "schedule", slot },
          state: "skipped",
          reason: "missed",
          startedAt: at,
          finishedAt: at,
        });
      });
      await disableCompletedOnce(workspaceId, slot);
      broadcastState();
    },
    handledOnce: async (workspaceId, slot) => {
      await disableCompletedOnce(workspaceId, slot);
      broadcastState();
    },
    error: reportAutomationError,
  });
  // eslint-disable-next-line prefer-const
  automationRouter = new AutomationEventRouter(
    automationJournal,
    (workspaceId) => {
      void drainAutomationEvents(workspaceId).catch((error) => reportAutomationError(workspaceId, error));
    },
    (rule) => {
      const workspace = getState().workspaces.find(
        (item) => item.id === rule.workspaceId && item.kind === "automation",
      );
      return Boolean(
        workspace?.automation?.enabled &&
        workspace.automation.updatedAt === rule.automation.updatedAt &&
        (workspace.profileId || "default") === rule.profileId,
      );
    },
  );
  // Issue triggers poll only the repositories that enabled automations name, through the automation's own profile.
  const githubIssuePoller = new GitHubIssuePoller({
    targets: () => {
      const { targets } = planGitHubIssuePolling(getState());
      // Keep these connections' API sessions alive when a review sync only covers open profiles.
      github.setIssuePollConnections(targets.map((item) => ({ id: item.connectionId, profileId: item.profileId })));
      return targets;
    },
    unreachable: () => planGitHubIssuePolling(getState()).unreachable,
    onHealthChange: () => broadcastState(),
    resolve: (target) => {
      const integrations = getState().settings.integrations;
      const connection = integrations.github.connections.find(
        (item) =>
          item.id === target.connectionId &&
          (item.profileId || "default") === target.profileId &&
          item.enabled !== false,
      );
      if (!connection) return null;
      const token = credentialStore.getSecret(connection.tokenRef || "");
      if (!token) throw new Error("PAT is missing.");
      const [owner, repo] = target.repositoryName.split("/");
      return {
        feed: github.issueActivityFeed(connection, token, owner!, repo!),
        host: new URL(connection.hostUrl || "https://github.com").host,
        intervalMs:
          computeMinPollSeconds([connection as { pollSeconds?: number }], integrations.github.defaultPollSeconds) *
          1000,
      };
    },
    cursors: new GitHubIssueCursorStore(path.join(userDataPath, "github-issue-cursors.json"), (message) =>
      log.warn(message),
    ),
    publish: (event) => automationEventBus.publish(event),
    warn: (message, meta) => log.warn(message, meta),
    info: (message, meta) => log.info(message, meta),
  });
  shared.githubIssuePollHealth = () => githubIssuePoller.health();
  const gitlabIssuePoller = new RepositoryIssuePoller<GitLabIssueCursor, GitLabIssuePollTarget>({
    provider: "GitLab",
    targets: () => planGitLabIssuePolling(getState()).targets,
    unreachable: () => planGitLabIssuePolling(getState()).unreachable,
    onHealthChange: () => broadcastState(),
    resolve: (target) => {
      const settings = getState().settings.integrations.gitlab;
      const lookup = () =>
        getState().settings.integrations.gitlab.connections.find(
          (item) =>
            item.id === target.connectionId &&
            (item.profileId || "default") === target.profileId &&
            item.enabled !== false &&
            gitLabIssuePollScope(item) === target.scope,
        );
      const connection = lookup();
      if (!connection) return null;
      const token = credentialStore.getSecret(connection.tokenRef || "");
      if (!token) throw new Error("PAT is missing.");
      return {
        intervalMs: computeMinPollSeconds([connection], settings.defaultPollSeconds) * 1000,
        read: (cursor, now) => gitlab.pollIssueActivity(connection, token, target, cursor, now),
        isCurrent: () => {
          const current = lookup();
          return Boolean(
            current &&
            credentialStore.getSecret(current.tokenRef || "") === token &&
            planGitLabIssuePolling(getState()).targets.some(
              (item) =>
                item.profileId === target.profileId &&
                item.connectionId === target.connectionId &&
                item.scope === target.scope &&
                item.repositoryName.toLowerCase() === target.repositoryName.toLowerCase(),
            ),
          );
        },
      };
    },
    cursors: new IssueCursorStore(
      path.join(userDataPath, "gitlab-issue-cursors.json"),
      (message) => log.warn(message),
      gitLabIssueCursorSchema,
      "GitLab",
    ),
    publish: (event) => automationEventBus.publish(event),
    failure: gitLabIssuePollFailure,
    warn: (message, meta) => log.warn(message, meta),
    info: (message, meta) => log.info(message, meta),
  });
  shared.gitlabIssuePollHealth = () => gitlabIssuePoller.health();
  const giteaIssuePoller = new RepositoryIssuePoller<GitHubIssueCursor>({
    provider: "Gitea",
    targets: () => planIssuePolling(getState(), "gitea").targets,
    unreachable: () => planIssuePolling(getState(), "gitea").unreachable,
    onHealthChange: () => broadcastState(),
    resolve: (target) => {
      const session = gitea.session(target.connectionId, target.profileId);
      const repository = session.repository(target.repositoryName);
      return {
        intervalMs: computeMinPollSeconds([session.connection], getGiteaSettings().defaultPollSeconds) * 1000,
        read: (cursor, now) =>
          pollGiteaIssueActivity(
            repository,
            target.repositoryName,
            session.connection,
            cursor,
            now,
            session.assertCurrent,
          ),
      };
    },
    failure: (error, repository) => {
      const detail =
        error instanceof GiteaHttpError || error instanceof ClientRequestError
          ? error.message
          : "Gitea could not return a complete issue activity window.";
      return { message: `Issue polling for ${repository} is failing. ${detail}` };
    },
    cursors: new GitHubIssueCursorStore(
      path.join(userDataPath, "gitea-issue-cursors.json"),
      (message) => log.warn(message),
      "Gitea",
    ),
    publish: (event) => automationEventBus.publish(event),
    warn: (message, meta) => log.warn(message, meta),
    info: (message, meta) => log.info(message, meta),
  });
  shared.giteaIssuePollHealth = () => giteaIssuePoller.health();
  shared.deliverAutomationClosure = async (event) => {
    await Promise.all(
      getState()
        .workspaces.filter((workspace) => workspace.kind === "automation" && workspace.automation)
        .map((workspace) =>
          automationRouter.route(
            {
              workspaceId: workspace.id,
              profileId: workspace.profileId || "default",
              automation: workspace.automation!,
            },
            event,
            automationPollIntervalMs(event, getState().settings.integrations),
          ),
        ),
    );
  };
  function automationDefinitionsFor(
    windowId?: string,
    operationProfileId?: string,
    grantParentId?: string,
    assertGrant?: () => void,
  ): AutomationDefinitions {
    return new AutomationDefinitions({
      store,
      assertScope: (workspaceId, draft) => {
        assertGrant?.();
        if (!operationProfileId) return assertWorkspaceInViewerProfile(workspaceId, windowId);
        const state = draft || getState();
        const workspace = state.workspaces.find((item) => item.id === workspaceId);
        if (
          !workspace ||
          (workspace.profileId || "default") !== operationProfileId ||
          !state.profiles.some((profile) => profile.id === operationProfileId)
        )
          throw new Error("Automation workspace is no longer available in this profile");
        if (grantParentId) {
          const parent = state.workspaces.find((item) => item.id === grantParentId);
          if (
            !parent ||
            parent.internalMcpEnabled !== true ||
            (parent.profileId || "default") !== operationProfileId ||
            (workspaceId !== grantParentId &&
              (workspace.kind !== "automation" || workspace.automation?.parentWorkspaceId !== grantParentId))
          )
            throw new Error("Automation workspace is outside the agent grant");
          assertAutomationParent(parent);
        }
      },
      changed: () => {
        sessions.syncWithState(getState());
        void shared.internalMcpBroker?.revokeInvalid().catch((error) => reportAutomationError("grants", error));
        void shared.sshMcpBroker?.revokeInvalid().catch((error) => reportAutomationError("grants", error));
        broadcastState();
        void shared.automationScheduler.refresh().catch((error) => reportAutomationError("scheduler", error));
        void syncJiraPolling();
        for (const workspace of getState().workspaces) {
          if (
            workspace.kind === "automation" &&
            workspace.automation?.enabled &&
            workspace.automation.trigger.type === "event"
          )
            void drainAutomationEvents(workspace.id).catch((error) => reportAutomationError(workspace.id, error));
        }
      },
      resetFailures: async (workspaceId) => {
        await automationJournal.update(workspaceId, (state) => {
          state.consecutiveFailures = 0;
        });
      },
    });
  }

  let unsubscribeSystemResume: (() => void) | undefined;

  function subscribe(): void {
    unsubscribeSystemResume = dependencies.onSystemResume?.(() => {
      void shared.automationScheduler.refresh(true).catch((error) => reportAutomationError("scheduler", error));
    });
    automationEventBus.subscribe((event) => {
      for (const workspace of getState().workspaces) {
        if (workspace.kind !== "automation" || !workspace.automation) continue;
        const profileId = workspace.profileId || "default";
        void automationRouter
          .route(
            { workspaceId: workspace.id, profileId, automation: workspace.automation },
            event,
            automationPollIntervalMs(event, getState().settings.integrations),
          )
          .catch((error) => reportAutomationError(workspace.id, error));
      }
    });
  }

  return {
    reportAutomationError,
    stopAutomationRuns,
    automationDefinitionsFor,
    githubIssuePoller,
    gitlabIssuePoller,
    giteaIssuePoller,
    drainAutomationEvents,
    subscribe,
    stopSystemResume(): void {
      unsubscribeSystemResume?.();
    },
    api: {
      async createAutomation(
        rawInput: {
          parentWorkspaceId: string;
          name: string;
          definition: unknown;
          isolated?: boolean;
          jiraMcpEnabled?: boolean;
          githubMcpEnabled?: boolean;
          gitlabMcpEnabled?: boolean;
          giteaMcpEnabled?: boolean;
          sshMcpEnabled?: boolean;
          checkout?: { mode: "here" } | { mode: "worktree"; repository?: string; branch: string };
          idempotencyKey?: string;
        },
        windowId?: string,
        internal?: { actor: AutomationActor; profileId: string; parentWorkspaceId: string; assertGrant: () => void },
        remoteOrigin?: "mobile",
      ) {
        const input = automationCreateSchema.parse(rawInput);
        const actor: AutomationActor = internal?.actor || {
          kind: parseRemoteViewerId(windowId) ? remoteOrigin || "remote" : "desktop",
        };
        // GitHub write access is switched on only at the desktop (or by an agent that has it itself).
        const githubOptIn = parseRemoteViewerId(windowId) ? false : input.githubMcpEnabled;
        const gitlabOptIn = parseRemoteViewerId(windowId) ? false : input.gitlabMcpEnabled;
        const giteaOptIn = actor.kind === "desktop" && input.giteaMcpEnabled === true;
        if (input.checkout?.mode === "worktree") {
          if (internal) {
            internal.assertGrant();
            if (input.parentWorkspaceId !== internal.parentWorkspaceId)
              throw new Error("Automation parent is outside the agent grant");
          } else assertWorkspaceInViewerProfile(input.parentWorkspaceId, windowId);
          const state = getState();
          const parent = state.workspaces.find((item) => item.id === input.parentWorkspaceId);
          assertAutomationParent(parent);
          const profileId = parent.profileId || "default";
          if (internal && profileId !== internal.profileId)
            throw new Error("Automation parent is outside the agent profile");
          const inputHash = createHash("sha256")
            .update(JSON.stringify(internal ? { input, canSkipPermissions: actor.canSkipPermissions === true } : input))
            .digest("hex");
          const previous = late.operations.findByKey(profileId, parent.id, input.idempotencyKey!);
          if (previous) {
            if (previous.inputHash !== inputHash)
              throw new Error("This idempotency key was already used with a different request");
            return { operationId: previous.operationId, replayed: true };
          }
          const source = input.definition;
          const now = new Date().toISOString();
          const definition = automationStateSchema.parse({
            ...source,
            parentWorkspaceId: parent.id,
            createdBy: { kind: actor.kind, ...(actor.sessionId ? { sessionId: actor.sessionId } : {}) },
            createdAt: now,
            updatedAt: now,
            enabledAt: source.enabled ? now : null,
          });
          assertAutomationEventScope(state, profileId, definition.trigger);
          if (input.jiraMcpEnabled && !parent.jiraMcpEnabled) throw new Error("Parent has not enabled Jira tools");
          if (input.githubMcpEnabled && !parent.githubMcpEnabled)
            throw new Error("Parent has not enabled GitHub tools");
          if (input.gitlabMcpEnabled && !parent.gitlabMcpEnabled)
            throw new Error("Parent has not enabled GitLab tools");
          if (giteaOptIn && !parent.giteaMcpEnabled) throw new Error("Parent has not enabled Gitea tools");
          if (input.sshMcpEnabled && !parent.sshMcpEnabled) throw new Error("Parent has not enabled SSH tools");
          if (
            state.workspaces.filter(
              (item) => item.kind === "automation" && item.automation?.parentWorkspaceId === parent.id,
            ).length >= MAX_AUTOMATIONS_PER_WORKSPACE
          )
            throw new Error("Automation limit reached");
          const selected = input.checkout.repository || "";
          if (
            selected &&
            ![parent.cwd, ...(parent.gitRoots || [])].some((root) => path.resolve(root) === path.resolve(selected))
          )
            throw new Error("Selected repository is not part of this workspace");
          const repository = resolveWorktreeRepoPath(parent, selected);
          const branch = input.checkout.branch;
          await execFileTextImpl("git", ["check-ref-format", "--branch", branch], { cwd: repository });
          try {
            const inside = await execFileTextImpl("git", ["rev-parse", "--is-inside-work-tree"], { cwd: repository });
            if (inside.stdout.trim() !== "true") throw new Error("not a git repository");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (!/not a git repository/iu.test(message)) throw error;
            throw new Error(
              `“${repository}” is not a Git working tree. Choose “Use parent workspace” or select a Git repository.`,
              { cause: error },
            );
          }
          const parentCwd = parent.cwd;
          const reservedWorkspaceId = `workspace-${randomUUID()}`;
          const accepted = await late.operations.accept(
            {
              kind: OPERATION_KIND_AUTOMATION_PROVISION,
              profileId,
              originWorkspaceId: parent.id,
              idempotencyKey: input.idempotencyKey!,
              inputHash,
              initialStep: "preparing-worktree",
              intent: { parentWorkspaceId: parent.id, workspaceId: reservedWorkspaceId, repository, branch },
            },
            async (handle) =>
              withWorktreeMutationLock(async () => {
                internal?.assertGrant();
                const current = getState().workspaces.find((item) => item.id === input.parentWorkspaceId);
                assertAutomationParent(current);
                if (
                  current.cwd !== parentCwd ||
                  (current.profileId || "default") !== profileId ||
                  ![current.cwd, ...(current.gitRoots || [])].some(
                    (root) => path.resolve(root) === path.resolve(repository),
                  )
                )
                  throw new Error("Automation parent changed while preparing the worktree");
                const worktree = await ensureWorktree(repository, branch, { requireNewBranch: true });
                try {
                  await handle.update({ step: "creating-workspace", artifacts: { worktree } });
                  const workspaceId = await automationDefinitionsFor(
                    undefined,
                    profileId,
                    internal?.parentWorkspaceId,
                    internal?.assertGrant,
                  ).create(
                    input.parentWorkspaceId,
                    input.name,
                    input.definition,
                    actor,
                    input.isolated === true,
                    {
                      jiraMcpEnabled: input.jiraMcpEnabled,
                      githubMcpEnabled: githubOptIn,
                      gitlabMcpEnabled: gitlabOptIn,
                      giteaMcpEnabled: giteaOptIn,
                      sshMcpEnabled: input.sshMcpEnabled,
                    },
                    { workspaceId: reservedWorkspaceId, cwd: worktree, parentCwd, profileId },
                  );
                  if (internal) {
                    const workspace = getState().workspaces.find((item) => item.id === workspaceId);
                    if (workspace?.automation) {
                      await automationAgentChanges.append({
                        workspaceId,
                        profileId,
                        workspaceName: workspace.name,
                        action: "created",
                        summary: describeAgentAutomation(workspace.automation),
                      });
                      log.info("automation agent change", { workspaceId, profileId, action: "created" });
                      broadcastState();
                    }
                  }
                  await handle.update({ step: "ready", workspaceId });
                  return { workspaceId, name: input.name };
                } catch (error) {
                  const message = error instanceof Error ? error.message : String(error);
                  throw Object.assign(new Error(`${message}. The worktree remains at ${worktree}.`), {
                    classification: "partial",
                  });
                }
              }),
          );
          return { operationId: accepted.record.operationId, replayed: accepted.replayed };
        }
        const workspaceId = await automationDefinitionsFor(windowId).create(
          input.parentWorkspaceId,
          input.name,
          input.definition,
          actor,
          input.isolated === true,
          {
            jiraMcpEnabled: input.jiraMcpEnabled,
            githubMcpEnabled: githubOptIn,
            gitlabMcpEnabled: gitlabOptIn,
            giteaMcpEnabled: giteaOptIn,
            sshMcpEnabled: input.sshMcpEnabled,
          },
        );
        return { workspaceId };
      },
      async updateAutomation(
        input: {
          workspaceId: string;
          expectedUpdatedAt: string;
          name?: string;
          isolated?: boolean;
          definition: unknown;
          jiraMcpEnabled?: boolean;
          githubMcpEnabled?: boolean;
          gitlabMcpEnabled?: boolean;
          giteaMcpEnabled?: boolean;
          sshMcpEnabled?: boolean;
        },
        windowId?: string,
        remoteOrigin?: "mobile",
      ) {
        const actor: AutomationActor = { kind: parseRemoteViewerId(windowId) ? remoteOrigin || "remote" : "desktop" };
        await automationDefinitionsFor(windowId).update(
          input.workspaceId,
          input.expectedUpdatedAt,
          input.definition,
          actor,
          {
            jiraMcpEnabled: input.jiraMcpEnabled,
            // A remote viewer may switch it off, never on.
            githubMcpEnabled: parseRemoteViewerId(windowId)
              ? input.githubMcpEnabled === false
                ? false
                : undefined
              : input.githubMcpEnabled,
            gitlabMcpEnabled: parseRemoteViewerId(windowId)
              ? input.gitlabMcpEnabled === false
                ? false
                : undefined
              : input.gitlabMcpEnabled,
            giteaMcpEnabled: actor.kind === "desktop" ? input.giteaMcpEnabled : undefined,
            sshMcpEnabled: input.sshMcpEnabled,
            name: input.name,
            isolated: input.isolated,
          },
        );
        return getPayload();
      },
      async setAutomationEnabled(
        input: { workspaceId: string; expectedUpdatedAt: string; enabled: boolean },
        windowId?: string,
      ) {
        await automationDefinitionsFor(windowId).setEnabled(input.workspaceId, input.enabled, input.expectedUpdatedAt);
        return getPayload();
      },
      async runAutomationNow(input: { workspaceId: string; idempotencyKey: string }, windowId?: string) {
        assertWorkspaceInViewerProfile(input.workspaceId, windowId);
        if (!/^[A-Za-z0-9._:-]{8,200}$/u.test(input.idempotencyKey)) throw new Error("Invalid idempotency key");
        return {
          runId: await shared.automationRunner!.fire(
            input.workspaceId,
            { type: "manual" },
            undefined,
            input.idempotencyKey,
          ),
        };
      },
      async stopAutomationRun(input: { workspaceId: string; runId: string }, windowId?: string) {
        assertWorkspaceInViewerProfile(input.workspaceId, windowId);
        const workspace = getState().workspaces.find(
          (item) => item.id === input.workspaceId && item.kind === "automation",
        );
        if (!workspace) throw new Error("Automation not found");
        await shared.automationRunner!.stop(input.workspaceId, input.runId);
        return getPayload();
      },
      async listAutomationRuns(input: { workspaceId: string; offset?: number; limit?: number }, windowId?: string) {
        assertWorkspaceInViewerProfile(input.workspaceId, windowId);
        if (!getState().workspaces.some((item) => item.id === input.workspaceId && item.kind === "automation"))
          throw new Error("Automation not found");
        const state = await automationJournal.read(input.workspaceId);
        assertWorkspaceInViewerProfile(input.workspaceId, windowId);
        if (!getState().workspaces.some((item) => item.id === input.workspaceId && item.kind === "automation"))
          throw new Error("Automation not found");
        const offset = Math.max(0, Math.floor(input.offset || 0));
        const limit = Math.min(100, Math.max(1, Math.floor(input.limit || 20)));
        return {
          runs: [...state.runs]
            .reverse()
            .slice(offset, offset + limit)
            .map((run) => ({
              ...automationRunSummary(run),
              canOpenAgent: Boolean(
                run.sessionId &&
                (state.latestSessionRuns[run.sessionId] ??
                  state.runs.findLast((item) => item.sessionId === run.sessionId)?.runId) === run.runId,
              ),
            })),
          total: state.runs.length,
        };
      },
      async deleteAutomationRuns(rawInput: AutomationDeleteRunsInput, windowId?: string) {
        const input = automationDeleteRunsSchema.parse(rawInput);
        assertWorkspaceInViewerProfile(input.workspaceId, windowId);
        const runIds = new Set(input.runIds);
        const deleted = await automationJournal.update(input.workspaceId, (state) => {
          assertWorkspaceInViewerProfile(input.workspaceId, windowId);
          if (
            !getState().workspaces.some(
              (workspace) => workspace.id === input.workspaceId && workspace.kind === "automation",
            )
          )
            throw new Error("Automation not found");
          const before = state.runs.length;
          state.runs = state.runs.filter(
            (run) => !runIds.has(run.runId) || ["starting", "running", "awaiting-user"].includes(run.state),
          );
          return before - state.runs.length;
        });
        return { deleted };
      },
      async getAutomationRunResult(input: { workspaceId: string; runId: string }, windowId?: string) {
        assertWorkspaceInViewerProfile(input.workspaceId, windowId);
        const workspace = getState().workspaces.find(
          (item) => item.id === input.workspaceId && item.kind === "automation",
        );
        if (!workspace) throw new Error("Automation not found");
        const cwd = workspace.cwd;
        if (!/^[0-9a-f-]{36}$/iu.test(input.runId)) throw new Error("Invalid run id");
        const history = await automationJournal.read(input.workspaceId);
        const run = history.runs.find((item) => item.runId === input.runId);
        if (!run) throw new Error("Automation run not found");
        assertWorkspaceInViewerProfile(input.workspaceId, windowId);
        const current = getState().workspaces.find(
          (item) => item.id === input.workspaceId && item.kind === "automation",
        );
        if (!current || current.cwd !== cwd) throw new Error("Automation changed while reading its result");
        const latestSessionRunId = run.sessionId
          ? (history.latestSessionRuns[run.sessionId] ??
            history.runs.findLast((item) => item.sessionId === run.sessionId)?.runId)
          : null;
        const output =
          (run.outputFormat !== "screen" &&
          latestSessionRunId === run.runId &&
          run.sessionId &&
          parseSessionId(run.sessionId)?.workspaceId === input.workspaceId
            ? await renderAutomationTerminalOutput(
                terminalReplay.snapshot(run.sessionId).data,
                sessions.sessions.get(run.sessionId),
              )
            : "") ||
          run.output ||
          "";
        const diagnostics = { output: output || null, exitCode: run.exitCode ?? null };
        if (run.taskWorkspaceId || run.reviewWorkspaceId) return { result: run.resultExcerpt ?? null, ...diagnostics };
        const result = await readAutomationResult(cwd, input.workspaceId, input.runId, 128 * 1024);
        assertWorkspaceInViewerProfile(input.workspaceId, windowId);
        const latest = getState().workspaces.find(
          (item) => item.id === input.workspaceId && item.kind === "automation",
        );
        if (!latest || latest.cwd !== cwd) throw new Error("Automation changed while reading its result");
        return { result: result ?? null, ...diagnostics };
      },
      async setAutomationsPaused(input: { paused: boolean }) {
        const resuming = getState().settings.automations.paused && !input.paused;
        await store.mutate((draft: AppState) => {
          draft.settings.automations.paused = input.paused === true;
        });
        await shared.automationScheduler.refresh(resuming);
        if (!input.paused)
          for (const workspace of getState().workspaces)
            if (workspace.kind === "automation")
              void drainAutomationEvents(workspace.id).catch((error) => reportAutomationError(workspace.id, error));
        broadcastState();
        return getPayload();
      },
    },
  };
}
