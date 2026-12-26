import { isCompanionPrimaryHosted } from "../shared/companion-primary.js";
import { findWorkspace } from "./runtime-utils.js";
import { createSessionId } from "./default-state.js";
import type { AppState } from "../shared/types/state.js";
import type { JiraDevelopmentAgent } from "../shared/jira-development.js";
import { randomUUID } from "node:crypto";
import { gitHubIssueDevelopmentPrompt } from "../shared/github-issue.js";
import { issueTopic } from "./worktree-task-file.js";
import { APP_CONFIG } from "../../config/app-config.js";
import { createTaskService } from "./internal-mcp/task-service.js";
import { parseAgentCommand } from "../shared/agent-ssh.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import type { RuntimeDependencies } from "./runtime-context.js";
import type { createRuntimeReviewStart } from "./runtime-review-start.js";
import { getLogger } from "./logger.js";
import { looksLikeShellPrompt } from "./runtime-utils.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";
import type { createRuntimeAutomations } from "./runtime-automations.js";
import type { createRuntimeSessions } from "./runtime-sessions.js";
import type { createRuntimeAttentionManager } from "./runtime-attention.js";
import type { createRuntimeModules } from "./runtime-modules.js";
import type { createRuntimeTerminalIo } from "./runtime-terminal-io.js";
import type { createRuntimeSharedState } from "./runtime-shared-state.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeTaskAgentsLate {
  readonly taskHandlers: Untyped;
  readonly syncSessionSignalsWithState: () => void;
  readonly clearProjectAlerts: (projectId: string, panelId?: string | null) => void;
  readonly operations: Untyped;
  readonly taskRunner: Untyped;
}

export interface RuntimeTaskAgentsCtx {
  late: RuntimeTaskAgentsLate;
  getWindowProfileId: (windowId: string | undefined) => string | null;
  shared: RuntimeSharedState;
  dependencies: RuntimeDependencies;
  sessions: Untyped;
  getState: () => AppState;
  store: Untyped;
  getPayload: ReturnType<typeof createRuntimePayload>["getPayload"];
  selectInstalledAgentTemplate: ReturnType<typeof createRuntimeReviewStart>["selectInstalledAgentTemplate"];
  broadcastState: () => void;
  ensureSessionSafe: (sessionId: string) => void;
  execFileTextImpl: (...args: Untyped[]) => Untyped;
  worktreeTreePath: (repoPath: string, branchOrName: string) => string;
  ensureWorktree: (
    repoPath: string,
    branchOrName: string,
    options?: { richErrorHandling?: boolean; baseCommit?: string; requireNewBranch?: boolean },
  ) => Promise<string>;
}

export function createRuntimeTaskAgents(ctx: RuntimeTaskAgentsCtx) {
  const {
    late,
    getWindowProfileId,
    shared,
    dependencies,
    sessions,
    getState,
    store,
    getPayload,
    selectInstalledAgentTemplate,
    broadcastState,
    ensureSessionSafe,
    execFileTextImpl,
    worktreeTreePath,
    ensureWorktree,
  } = ctx;
  function pendingTaskKey(profileId: string, normalizedCwd: string): string {
    if (!normalizedCwd) return "";
    return `${profileId || "default"} ${normalizedCwd}`;
  }
  // Subset of TaskStateKind values that indicate a task is actively touching
  // the worktree. Other states (idle/paused/completed/failed) leave the
  // filesystem inert, so multiple inert tasks at the same cwd are allowed to
  // coexist — the guard only fires when one of them is doing real work.
  // "capturing-context" is attached-mode-only (Companion loop) — included so
  // the same-cwd guard treats a mid-capture attached task as active, exactly
  // like the runner's own _setTaskState ACTIVE set.
  const ACTIVE_TASK_STATES: ReadonlySet<string> = new Set([
    "running",
    "evaluating",
    "judge-evaluating",
    "refreshing",
    "capturing-context",
  ]);
  // An attached companion task never owns its Primary — it only references
  // it via workerWorkspaceId/workerPanelId (plan section 3, 8.6). Deleting that
  // source workspace, or removing the panel that hosts it, would silently
  // orphan the loop with no way back short of recreating the companion task —
  // and while the loop is live the Primary tab is PRESENTED inside the task
  // workspace, so the deletion would also make a tab the user is looking at
  // vanish from under them.
  //
  // The predicate is the shared hosting one (shared/companion-primary.ts), the
  // very same function the renderer uses to decide where to draw the tab: what
  // is on screen and what may be deleted can therefore never disagree. It is
  // wider than the old "actively executing" set — idle / brief-ready /
  // awaiting-user / paused all host the Primary and all refuse the delete.
  // After completed/failed the tab has returned home and the existing inactive
  // semantics apply again (delete allowed, task flagged primaryMissing).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function findActiveCompanionSource(state: any, sourceWorkspaceId: string, sourcePanelId?: string): any {
    return (state.workspaces || []).find(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (ws: any) =>
        ws.kind === "task" &&
        ws.task?.workerWorkspaceId === sourceWorkspaceId &&
        (!sourcePanelId || ws.task.workerPanelId === sourcePanelId) &&
        isCompanionPrimaryHosted(ws.task),
    );
  }
  // Every attached companion task bound to this source workspace/panel,
  // regardless of task state. findActiveCompanionSource above only *refuses*
  // deletion while the loop is actively working; an idle/paused/awaiting-user
  // one is legitimately deletable, but it still loses its Primary — and a
  // companion task whose Primary silently vanished would flip to "running" on
  // Continue and inject into a dead session. Callers that go through with the
  // deletion use this to mark those tasks instead.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function findAttachedCompanionsFor(state: any, sourceWorkspaceId: string, sourcePanelId?: string): any[] {
    return (state.workspaces || []).filter(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (ws: any) =>
        ws.kind === "task" &&
        ws.task?.mode === "attached" &&
        ws.task.workerWorkspaceId === sourceWorkspaceId &&
        (!sourcePanelId || ws.task.workerPanelId === sourcePanelId) &&
        !ws.task.primaryMissing,
    );
  }
  function normalizeTaskCwd(cwd: string | undefined | null): string {
    return String(cwd || "")
      .replace(/[\\/]+$/, "")
      .toLowerCase();
  }
  // Resolve the profile the caller is acting under. Used by every same-cwd
  // guard so a task in profile A cannot block creation in profile B.
  //   - windowId path: pick from windowSlots (Electron desktop / remote per
  //     window). Same lookup the rest of the runtime uses.
  //   - Telegram / API path: inherit from the parent workspace's profile, so
  //     a task created from a remote command lands in the right profile and
  //     is checked against the right set of in-profile conflicts.
  //   - Last-resort fallback to "default" — matches how state normalization
  //     fills missing profileId values elsewhere.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function resolveCallerProfileId(state: any, windowId: string | undefined, parentWorkspaceId?: string): string {
    if (windowId) {
      // Viewer-aware: resolves desktop slot ids AND remote viewer ids.
      const viewerProfileId = getWindowProfileId(windowId);
      if (viewerProfileId) return viewerProfileId;
    }
    if (parentWorkspaceId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const parent = (state.workspaces || []).find((w: any) => w.id === parentWorkspaceId);
      if (parent?.profileId) return parent.profileId;
    }
    // Last-resort fallback aligned with taskRunner.createTaskWorkspace: when
    // neither windowId nor parentWorkspaceId resolves, the workspace lands
    // deterministically in "default" (never windowSlots[0], which is
    // arbitrary in a multi-window install). The guard must check the same
    // profile, otherwise a legacy/programmatic create (e.g. an internal
    // caller without window context) would consult the wrong profile and
    // either false-allow or false-block.
    return "default";
  }
  // Same-cwd guard shared by createTaskWorkspace, startTask, and resumeTask.
  // Throws the user-facing message that bubbles up to the dialog's inline
  // error banner (and Telegram bot replies). `selfWorkspaceId` is the
  // workspace the caller already "owns" — start/resume must exempt their own
  // workspace from the conflict check.
  function assertNoConflictingActiveTask(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    state: any,
    intendedCwd: string,
    callerProfileId: string,
    selfWorkspaceId: string | null = null,
  ): void {
    const normalizedCwd = normalizeTaskCwd(intendedCwd);
    if (!normalizedCwd) return;
    if (shared.pendingTaskWorkspaceDeletions.has(pendingTaskKey(callerProfileId, normalizedCwd))) {
      log.warn("task guard: cwd is pending deletion of another task workspace", {
        cwd: intendedCwd,
        callerProfileId,
      });
      throw new Error(
        "The previous task agent for this directory is still finishing cleanup. Wait a moment and try again.",
      );
    }

    const conflicting = (state.workspaces || []).filter(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (ws: any) =>
        ws.kind === "task" &&
        ws.task &&
        ws.id !== selfWorkspaceId &&
        (ws.profileId || "default") === callerProfileId &&
        ACTIVE_TASK_STATES.has(ws.task.state) &&
        normalizeTaskCwd(ws.cwd) === normalizedCwd,
    );
    if (conflicting.length > 0) {
      log.warn("task guard: duplicate cwd detected (active task)", {
        cwd: intendedCwd,
        callerProfileId,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        conflictingWorkspaces: conflicting.map((ws: any) => ws.id),
      });
      throw new Error(
        `Another task agent ("${conflicting[0].name}") is currently running in this directory. ` +
          "Stop or delete it first, or pick a different location.",
      );
    }
  }
  const taskAgentReadiness = dependencies.taskAgentReadiness ?? { quietMs: 2_000, timeoutMs: 30_000 };
  // A task created over MCP is not activated, so nothing has spawned its
  // Worker/Judge PTYs yet, and the runner's first prompt would be written into
  // a session that does not exist. Bring both up and wait until the Worker's
  // agent has drawn its prompt and gone quiet before the prompt is typed in.
  async function spawnAndAwaitWorkerQuiet(
    workspaceId: string,
    workerSessionId: string,
    spawn: () => Promise<void>,
    timeoutMs = taskAgentReadiness.timeoutMs,
  ) {
    let lastOutputAt = 0;
    const onData = (payload: { sessionId?: string }) => {
      if (payload?.sessionId === workerSessionId) lastOutputAt = Date.now();
    };
    sessions.on("terminal:data", onData);
    try {
      await spawn();
      const deadline = Date.now() + timeoutMs;
      while (!(lastOutputAt > 0 && Date.now() - lastOutputAt >= taskAgentReadiness.quietMs)) {
        if (Date.now() >= deadline) {
          log.warn("task start: Worker agent did not settle in time, sending the prompt anyway", {
            workspaceId,
            sawOutput: lastOutputAt > 0,
          });
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    } finally {
      sessions.off("terminal:data", onData);
    }
  }
  // The Dashboard can change an idle task's agents while their processes already run. Before the first prompt
  // the changed ones are restarted, so the prompt reaches the new agent and not the old CLI.
  async function restartChangedTaskAgents(workspaceId: string) {
    const task = findWorkspace(getState(), workspaceId)?.task;
    const roles: Array<"worker" | "judge"> | undefined = task?.agentsChanged;
    if (!task || !roles?.length) return;
    const taskId = task.taskId;
    const workerSessionId = createSessionId(workspaceId, task.workerPanelId);
    const sessionIds = roles.map((role) =>
      role === "worker" ? workerSessionId : createSessionId(workspaceId, task.judgePanelId),
    );
    const restart = async () => {
      for (const sessionId of sessionIds) {
        const session = await sessions.restartSession(getState, sessionId);
        if (!session || session.status !== "running") throw new Error("The new agent could not start.");
      }
    };
    // Start can come over the mobile relay, which cancels a response not started within 30 s
    // (RELAY_HTTP_REQUEST_TIMEOUT_MS), so this wait stays well below it.
    if (roles.includes("worker"))
      await spawnAndAwaitWorkerQuiet(
        workspaceId,
        workerSessionId,
        restart,
        Math.min(taskAgentReadiness.timeoutMs, 20_000),
      );
    else await restart();
    await store.mutate((draft: AppState) => {
      const current = draft.workspaces.find((item) => item.id === workspaceId)?.task;
      if (!current || current.taskId !== taskId) return;
      const pending = current.agentsChanged?.filter((role) => !roles.includes(role));
      if (pending?.length) current.agentsChanged = pending;
      else delete current.agentsChanged;
      // A freshly started process has no conversation to clear.
      if (roles.length === 2) current.needsContextClear = false;
    });
  }
  async function startTaskWithAgents(workspaceId: string, shouldStart?: () => Promise<boolean>) {
    const task = findWorkspace(getState(), workspaceId)?.task;
    if (task?.workerPanelId && task.judgePanelId) {
      const workerSessionId = createSessionId(workspaceId, task.workerPanelId);
      const judgeSessionId = createSessionId(workspaceId, task.judgePanelId);
      await spawnAndAwaitWorkerQuiet(workspaceId, workerSessionId, async () => {
        await sessions.ensureSession(getState(), workerSessionId);
        await sessions.ensureSession(getState(), judgeSessionId);
      });
    }
    if (shouldStart && !(await shouldStart())) return { ok: false, payload: getPayload() };
    return late.taskHandlers.startTask(workspaceId);
  }
  /**
   * The agent a backend-started action launches: a tab template whose command is a plain Claude Code / Codex /
   * Copilot / OpenCode call, the configured worker provider first, and only one whose executable is installed.
   */
  /** The first installed agent tab template, by the task Worker's provider then a fixed order, or only `provider`. */
  async function startGitHubIssueAgent(
    workspaceId: string,
    profileId: string,
    agent: JiraDevelopmentAgent,
  ): Promise<void> {
    const selected = await selectInstalledAgentTemplate(getState(), agent);
    if (!selected) {
      throw new Error(
        `The ${agent} tab template or executable is unavailable. The workspace and issue context are ready.`,
      );
    }
    const panelId = `panel-${randomUUID()}`;
    const sessionId = createSessionId(workspaceId, panelId);
    let topic = "";
    await store.mutate((draft: AppState) => {
      const workspace = draft.workspaces.find(
        (item) => item.id === workspaceId && (item.profileId || "default") === profileId,
      );
      if (!workspace?.quickfix?.hasGitHubIssueContext || workspace.review?.provider !== "github") {
        throw new Error("The GitHub issue workspace changed before its agent could start.");
      }
      topic = issueTopic(
        workspace.githubWorkItems?.[0]?.ref.number ?? "GitHub issue",
        workspace.quickfix.branchName ?? "",
      );
      workspace.panels.push({
        id: panelId,
        title: selected.template.title,
        command: selected.template.command,
        startup: "manual",
        cwd: workspace.cwd,
      });
      workspace.activePanelId = panelId;
      workspace.activeViewId = sessionId;
    });
    const pending = {
      // The agent names its tab after the topic. One line: on Windows cmd.exe would drop the rest.
      prompt: `${topic}. ${gitHubIssueDevelopmentPrompt().replaceAll("\n", " ")}`,
      agentName: selected.parsed.provider,
      executable: selected.parsed.executable,
    };
    shared.pendingAgentInitialPrompt.set(sessionId, pending);
    try {
      sessions.syncWithState(getState());
      late.syncSessionSignalsWithState();
      broadcastState();
      const session = await sessions.restartSession(getState, sessionId);
      if (session?.status !== "running") {
        throw new Error(`The ${agent} session did not start. The workspace and issue context are ready.`);
      }
    } finally {
      if (shared.pendingAgentInitialPrompt.get(sessionId) === pending)
        shared.pendingAgentInitialPrompt.delete(sessionId);
    }
  }
  /**
   * Shared tail for openDockerSession/openLazydockerSession/openLazygitSession:
   * create or update `panelId` on the target workspace with the caller's
   * launch spec, activate it, and re-sync sessions/alerts. Each caller keeps
   * only its own launch-construction specifics (and "not found" wording).
   */
  async function openLaunchPanel(
    targetWorkspaceId: string,
    panelId: string,
    panelSpec: { title: string; command: string; launch: unknown; notFoundMessage: string },
  ) {
    await store.mutate((draft: AppState) => {
      const workspace = findWorkspace(draft, targetWorkspaceId);
      if (!workspace) {
        throw new Error(panelSpec.notFoundMessage);
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const existing = (workspace as any).panels?.find((panel: any) => panel.id === panelId);
      const nextPanel = {
        id: panelId,
        title: panelSpec.title,
        command: panelSpec.command,
        launch: panelSpec.launch,
        shell: true,
        startup: APP_CONFIG.ui.manualPanelStartup,
      };

      if (existing) {
        Object.assign(existing, nextPanel);
      } else {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (workspace as any).panels?.push(nextPanel);
      }

      draft.activeWorkspaceId = targetWorkspaceId;
      workspace.activePanelId = panelId;
    });

    sessions.syncWithState(getState());
    ensureSessionSafe(createSessionId(targetWorkspaceId, panelId));
    late.clearProjectAlerts(targetWorkspaceId, panelId);
    broadcastState();
    return getPayload();
  }

  function createRuntimeTaskService() {
    const taskService = createTaskService({
      log,
      getState,
      operations: late.operations,
      execFileText: (cmd, args, opts) => execFileTextImpl(cmd, args, opts),
      worktreeTreePath,
      ensureWorktree,
      assertNoConflictingActiveTask,
      createTaskWorkspace: (config, windowId, internal) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (shared._rt as any).createTaskWorkspace(config, windowId, internal),
      startTask: (workspaceId) => startTaskWithAgents(workspaceId),
      getAwaitingUserRoles: (workspaceId) => late.taskRunner.getAwaitingUserRoles(workspaceId),
      createCompanion: async (config) => {
        // Internal MCP grants are minted for a live panel; the source session is
        // resolved by the task handler and never accepted from tool arguments.
        const sessionParts = config.sourceSessionId.split(":");
        const sourceWorkspaceId = sessionParts.slice(0, -1).join(":");
        const sourcePanelId = sessionParts.at(-1) || "";
        const sourcePanel = getState()
          .workspaces.find((workspace) => workspace.id === sourceWorkspaceId)
          ?.panels.find((panel) => panel.id === sourcePanelId);
        const parsedPrimary = parseAgentCommand(sourcePanel?.command);
        const primaryProvider = parsedPrimary ? { providerId: parsedPrimary.provider, model: "" } : null;
        // Runtime handler methods are assembled onto the public runtime object below.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (shared._rt as any).createCompanionTask({ ...config, primaryProvider, activate: false }, undefined);
      },
      startCompanion: async (workspaceId) => {
        const task = findWorkspace(getState(), workspaceId)?.task;
        const result =
          task?.state === "paused"
            ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
              await (shared._rt as any).resumeTask(workspaceId)
            : // eslint-disable-next-line @typescript-eslint/no-explicit-any
              await (shared._rt as any).startTask(workspaceId);
        return result?.ok === true;
      },
      pauseCompanion: async (workspaceId) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (await (shared._rt as any).pauseTask(workspaceId))?.ok === true;
      },
      answerCompanion: async (workspaceId, questionIds, answer) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (await (shared._rt as any).answerCompanionTask(workspaceId, questionIds, answer))?.ok === true,
    });
    return taskService;
  }

  return {
    openLaunchPanel,
    findActiveCompanionSource,
    findAttachedCompanionsFor,
    pendingTaskKey,
    normalizeTaskCwd,
    startTaskWithAgents,
    assertNoConflictingActiveTask,
    ACTIVE_TASK_STATES,
    startGitHubIssueAgent,
    resolveCallerProfileId,
    restartChangedTaskAgents,
    createRuntimeTaskService,
  };
}

/** Values createRuntime creates after this point; each is read where the moved code reads it. */
export interface TaskRunnerInitLate {
  readonly reportAutomationError: ReturnType<typeof createRuntimeAutomations>["reportAutomationError"];
}

export interface TaskRunnerInitCtx {
  late: TaskRunnerInitLate;
  sessions: ReturnType<typeof createRuntimeSessions>["sessions"];
  markSessionPromptInjected: ReturnType<typeof createRuntimeAttentionManager>["markSessionPromptInjected"];
  getState: () => AppState;
  broadcastState: ReturnType<typeof createRuntimePayload>["broadcastState"];
  raiseAlert: ReturnType<typeof createRuntimeModules>["raiseAlert"];
  taskRunner: AgentTaskRunner;
  clearTerminalReplay: ReturnType<typeof createRuntimeTerminalIo>["clearTerminalReplay"];
  shared: ReturnType<typeof createRuntimeSharedState>;
  resetSessionSignal: ReturnType<typeof createRuntimeAttentionManager>["resetSessionSignal"];
  schedulePersist: ReturnType<typeof createRuntimePayload>["schedulePersist"];
  sessionSignals: ReturnType<typeof createRuntimeAttentionManager>["sessionSignals"];
  projectAlerts: ReturnType<typeof createRuntimeAttentionManager>["projectAlerts"];
  clearProjectAlerts: ReturnType<typeof createRuntimeAttentionManager>["clearProjectAlerts"];
}

/** What createRuntime hands to `taskRunner.init`: how the task runner reaches sessions, alerts and agents. */
export function createTaskRunnerInit(ctx: TaskRunnerInitCtx): Parameters<AgentTaskRunner["init"]>[0] {
  const {
    late,
    sessions,
    markSessionPromptInjected,
    getState,
    broadcastState,
    raiseAlert,
    taskRunner,
    clearTerminalReplay,
    shared,
    resetSessionSignal,
    schedulePersist,
    sessionSignals,
    projectAlerts,
    clearProjectAlerts,
  } = ctx;
  return {
    writeToSession(sessionId, data, signal) {
      sessions.writeToSession(sessionId, data, signal);
      markSessionPromptInjected(sessionId);
    },
    getState,
    broadcastState,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    raiseAlert({ projectId, panelId, sessionId, title, kind, detail, message, tier, urgency, exitCode }: any) {
      // Task runner completions/failures are authoritative — always T1.
      // `failed` variants are urgent so the user notices a broken task.
      const inferredUrgency = urgency || (kind === "waiting" || kind === "completed" ? "normal" : "urgent");
      raiseAlert({
        projectId,
        panelId,
        sessionId,
        title,
        kind,
        detail,
        message,
        tier: tier ?? 1,
        urgency: inferredUrgency,
        exitCode,
      });
    },
    async restartSession(sessionId) {
      taskRunner.cancelPendingInput(String(sessionId || ""));
      clearTerminalReplay(String(sessionId || ""));
      shared.sshMcpBroker?.revokeSession(String(sessionId || ""));
      shared.internalMcpBroker?.revokeSession(String(sessionId || ""));
      shared.reviewGitBroker?.revokeSession(String(sessionId || ""));
      await sessions.restartSession(getState, sessionId);
      resetSessionSignal(sessionId);
    },
    // Debounced persistence trigger. taskRunner mutates state in-memory and
    // relies on opportunistic store.mutate() calls elsewhere to flush to
    // disk. That's flaky for crash recovery: a task that flips to "running"
    // and is then killed before any unrelated mutation runs would never have
    // its active state persisted, so reconcileOnStartup wouldn't see it as a
    // candidate. Schedule an async save so lifecycle transitions reach disk.
    saveState() {
      schedulePersist();
    },
    // Krok 2/9 — is the session provably still working? busy flag plus recent
    // output (last 30s) or an active sub-agent burst. Used to avoid giving up
    // on the judge while it's mid-evaluation.
    isSessionBusy(sessionId: string) {
      const signal = sessionSignals.get(sessionId);
      if (!signal) return false;
      const recentOutput = signal.lastOutputAt > 0 && Date.now() - signal.lastOutputAt < 30_000;
      return Boolean(signal.busy) && recentOutput;
    },
    // Krok 1 — has this session proven it emits completion/UserPromptSubmit
    // hooks? Only then can we wait for a submit confirmation.
    isSessionHookCapable(sessionId: string) {
      const signal = sessionSignals.get(sessionId);
      return Boolean(signal?.completionHookCapable);
    },
    // Dropout detection — last output looks like a bare shell prompt, i.e. the
    // agent CLI exited back to its parent shell mid-task (forced update / crash)
    // without the PTY dying. Lets the task runner restart the agent.
    onTaskWaitResolved(workspaceId, sessionId) {
      const wait = projectAlerts
        .get(workspaceId)
        ?.alerts.find((alert) => alert.sessionId === sessionId && alert.detail?.startsWith("task-waiting:"));
      if (!wait) return;
      clearProjectAlerts(workspaceId, wait.panelId);
      broadcastState();
    },
    onTaskStateChanged(workspaceId, state) {
      // Only the task runner can confirm a Companion answer or a retry/reset
      // after failure. Leave unrelated terminal questions in the same workspace alone.
      const alerts = projectAlerts.get(workspaceId)?.alerts || [];
      for (const alert of alerts) {
        const answered = alert.detail === "companion:awaiting-user" && state !== "awaiting-user";
        const retried = alert.detail?.startsWith("task-failed") && state !== "failed";
        if (answered || retried) {
          clearProjectAlerts(workspaceId, alert.panelId);
          broadcastState();
        }
      }
      void shared.automationRunner
        ?.onTaskState(workspaceId, state)
        .catch((error) => late.reportAutomationError(workspaceId, error));
    },
    isAgentDroppedToShell(sessionId: string) {
      const signal = sessionSignals.get(sessionId);
      return Boolean(signal?.lastOutputLine && looksLikeShellPrompt(signal.lastOutputLine));
    },
  };
}
