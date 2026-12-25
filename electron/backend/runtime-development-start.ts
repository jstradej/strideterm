import {
  type StartPipelineAgentResult,
  type StartPipelineAgentInput,
  OPERATION_KIND_PIPELINE_AGENT,
  pipelineRunRelativeDir,
} from "../shared/pipeline-agent.js";
import { assertProfileExists } from "./runtime-context.js";
import { existsSync } from "node:fs";
import type { WorkspaceState, AppState } from "../shared/types/state.js";
import {
  pipelineFixBranchName,
  excludePipelineRunDir,
  writePipelineRunFiles,
  pipelineAgentPrompt,
  excludeLocalDir,
} from "./pipeline-agent-files.js";
import { errorMessage } from "../shared/error-message.js";
import { normalizeWorkspace, createSessionId } from "./default-state.js";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { parseAgentCommand } from "../shared/agent-ssh.js";
import { insertWorkspace } from "./workspace-order.js";
import { markWorkspaceWorked } from "./runtime-utils.js";
import {
  type StartJiraDevelopmentResult,
  type StartJiraDevelopmentInput,
  OPERATION_KIND_JIRA_DEVELOPMENT,
  jiraDevelopmentTask,
  JIRA_DEVELOPMENT_DIR,
  agentCommandWithModel,
  type JiraDevelopmentAgent,
  jiraDevelopmentKickoff,
} from "../shared/jira-development.js";
import { providerFromWorkspaceKind, REVIEW_PROVIDERS, assertNever } from "../shared/review-providers.js";
import { writeJiraIssueFiles, JIRA_ATTACHMENT_MAX_BYTES } from "./jira/jira-development-files.js";
import { mirrorActivationIntoSlot } from "./shared/runtime-provider-guards.js";
import { APP_CONFIG } from "../../config/app-config.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimeProviderManagers } from "./runtime-provider-managers.js";
import type { createRuntimeReviewStart } from "./runtime-review-start.js";
import type { createOperationRegistry } from "./operation-registry.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeDevelopmentStartLate {
  readonly operations: ReturnType<typeof createOperationRegistry>;
  readonly syncSessionSignalsWithState: () => void;
  readonly providerHandlers: Untyped;
  readonly giteaHandlers: Untyped;
}

export interface RuntimeDevelopmentStartCtx {
  late: RuntimeDevelopmentStartLate;
  getWindowProfileId: (windowId: string | undefined) => string | null;
  getState: () => AppState;
  getAzureSettings: ReturnType<typeof createRuntimeProviderManagers>["getAzureSettings"];
  selectInstalledAgentTemplate: ReturnType<typeof createRuntimeReviewStart>["selectInstalledAgentTemplate"];
  azure: ReturnType<typeof createRuntimeProviderManagers>["azure"];
  execFileTextImpl: (...args: Untyped[]) => Untyped;
  userDataPath: string;
  shared: RuntimeSharedState;
  store: Untyped;
  getViewerActiveWorkspaceId: (viewerId: string | undefined) => string;
  sessions: Untyped;
  broadcastState: () => void;
  refreshGit: (
    projectId?: string | null,
    options?: { useCache?: boolean; force?: boolean; rootPath?: string },
  ) => Promise<Untyped>;
  getProviderSettings: ReturnType<typeof createRuntimeProviderManagers>["getProviderSettings"];
  mirrorRemoteViewerWorkspace: (viewerId: string | undefined, workspaceId: string) => void;
}

export function createRuntimeDevelopmentStart(ctx: RuntimeDevelopmentStartCtx) {
  const {
    late,
    getWindowProfileId,
    getState,
    getAzureSettings,
    selectInstalledAgentTemplate,
    azure,
    execFileTextImpl,
    userDataPath,
    shared,
    store,
    getViewerActiveWorkspaceId,
    sessions,
    broadcastState,
    refreshGit,
    getProviderSettings,
    mirrorRemoteViewerWorkspace,
  } = ctx;
  const pipelineAgentFlights = new Map<string, Promise<StartPipelineAgentResult>>();
  /**
   * An interactive agent on a finished pipeline run that did not succeed: a checkout of the repository the run built
   * (a quick-fix worktree on a new `pipeline-fix/…` branch, put on the failed commit) or, for a repository outside
   * Azure Repos, a scratchpad — with the run's step logs and a BRIEF.md under `.strideterm/pipeline-run/<buildId>/`.
   * Answers at once with an operation id; the outcome comes as `operation:finished`.
   */
  async function startPipelineAgent(
    input: StartPipelineAgentInput,
    windowId?: string,
  ): Promise<StartPipelineAgentResult> {
    const viewerProfileId = windowId ? getWindowProfileId(windowId) : null;
    if (windowId && !viewerProfileId) throw new Error("The calling profile is no longer available.");
    const initialState = getState();
    const connection = getAzureSettings(initialState).connections.find((item) => item.id === input.connectionId);
    if (!connection || connection.enabled === false)
      throw new Error("The Azure DevOps connection is not available in this profile.");
    const profileId = String(connection.profileId || "default");
    if (viewerProfileId && viewerProfileId !== profileId) throw new Error("Cross-profile refused.");
    assertProfileExists(initialState, profileId);
    const { connectionId, projectName, buildId } = input;
    const originWorkspaceId = `pipeline:${connectionId}:${buildId}`;

    const replay = (record: import("./operation-registry.js").OperationRecord): StartPipelineAgentResult => ({
      started: true,
      operationId: record.operationId,
      replayed: true,
      ...(record.finishedAt
        ? {
            outcome: {
              operationId: record.operationId,
              kind: record.kind,
              profileId: record.profileId,
              ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
              finishedAt: record.finishedAt,
              ...(record.status === "succeeded"
                ? { result: record.result || {} }
                : { error: record.error || { code: record.status, message: "The pipeline agent did not start." } }),
            },
          }
        : {}),
    });
    const workspaceStillThere = (record: import("./operation-registry.js").OperationRecord) => {
      const workspace = record.workspaceId
        ? getState().workspaces.find((item) => item.id === record.workspaceId)
        : null;
      return Boolean(workspace && String(workspace.profileId || "default") === profileId && existsSync(workspace.cwd));
    };
    const exactRetry = late.operations.findByKey(profileId, originWorkspaceId, input.idempotencyKey);
    if (exactRetry && (exactRetry.status !== "succeeded" || workspaceStillThere(exactRetry))) return replay(exactRetry);
    // One agent per run: a second click while it starts, or while its workspace still exists, leads to that one.
    const existing = late.operations
      .list(profileId)
      .find(
        (record) =>
          record.kind === OPERATION_KIND_PIPELINE_AGENT &&
          record.originWorkspaceId === originWorkspaceId &&
          (!record.finishedAt || (record.status === "succeeded" && workspaceStillThere(record))),
      );
    if (existing) return replay(existing);
    const flightKey = `${profileId}:${originWorkspaceId}`;
    const inFlight = pipelineAgentFlights.get(flightKey);
    if (inFlight) return { ...(await inFlight), replayed: true };

    const runner = async (handle: import("./operation-registry.js").OperationHandle) => {
      const selected = await selectInstalledAgentTemplate(getState());
      if (!selected)
        throw new Error(
          "No installed agent is available. Add a Claude Code, Codex, GitHub Copilot or OpenCode tab template.",
        );
      const agentName = selected.parsed.provider;
      await handle.update({ step: "reading-run" });
      const run = await azure.getPipelineRunForAgent({ connectionId, projectName, buildId });
      if (run.status.toLowerCase() !== "completed")
        throw new Error("The run is still in progress. Start the agent once it has finished.");
      const { facts } = run;

      await handle.update({ step: "checkout" });
      let workspace: WorkspaceState;
      let checkoutNote: string;
      let checkout: "worktree" | "logs-only";
      let scratchpad: NonNullable<AppState["scratchpads"]>[number] | null = null;
      const branch = /^refs\/heads\/(.+)$/u.exec(facts.sourceBranch)?.[1] || "";
      if (run.repository?.type === "TfsGit" && run.repository.url && branch) {
        const repository = run.repository;
        let prepared: Awaited<ReturnType<typeof azure.openQuickFixWorkspace>> | null = null;
        let fixBranch = "";
        for (let attempt = 1; !prepared; attempt += 1) {
          fixBranch = pipelineFixBranchName(facts.pipelineName, facts.buildNumber, attempt);
          try {
            prepared = await azure.openQuickFixWorkspace({
              state: getState(),
              connectionId,
              projectName,
              repositoryId: repository.id,
              repositoryName: repository.name,
              remoteUrl: repository.url,
              baseBranch: branch,
              newBranchName: fixBranch,
              callerProfileId: profileId,
            });
          } catch (error) {
            if (attempt < 5 && /already exists/u.test(errorMessage(error))) continue;
            throw error;
          }
        }
        workspace = normalizeWorkspace(prepared.workspace);
        const git = async (args: string[]) =>
          String((await execFileTextImpl("git", args, { cwd: workspace.cwd, timeout: 60_000 }))?.stdout || "");
        const head = (await git(["rev-parse", "HEAD"])).trim();
        const branchTip = (await git(["rev-parse", `refs/remotes/origin/${branch}`])).trim();
        const failed = facts.sourceVersion;
        const short = (sha: string) => sha.slice(0, 8);
        checkoutNote = `branch ${fixBranch}, created from ${branch} at ${short(head)}.`;
        if (failed && head !== failed) {
          // The logs describe the failed commit, so the checkout goes there — but only a checkout that is still
          // exactly the fresh branch: a reused worktree may hold someone's work.
          const fresh = head === branchTip && !(await git(["status", "--porcelain"])).trim();
          const reachable = await git(["cat-file", "-e", `${failed}^{commit}`]).then(
            () => true,
            () => false,
          );
          if (fresh && reachable) {
            await git(["reset", "--hard", failed]);
            checkoutNote = `branch ${fixBranch} at the failed commit ${short(failed)}; ${branch} has moved on to ${short(branchTip)} since the run.`;
          } else {
            checkoutNote += ` The failed commit ${short(failed)} is not checked out: ${fresh ? "it is not in this branch any more" : "the checkout already had changes"}.`;
          }
        } else if (failed) {
          checkoutNote = `branch ${fixBranch} at the failed commit ${short(failed)}, still the tip of ${branch}.`;
        }
        await excludePipelineRunDir(workspace.cwd, git);
        checkout = "worktree";
      } else {
        const dir = path.join(userDataPath, "scratchpads", randomUUID());
        await mkdir(dir, { recursive: true });
        workspace = normalizeWorkspace({
          id: `workspace-${randomUUID()}`,
          name: "",
          icon: "📁",
          color: "#ffa424",
          kind: "terminal",
          source: "manual",
          pluginId: "",
          cwd: dir,
          profileId,
          notes: "",
          activePanelId: "",
          panels: [],
        });
        scratchpad = {
          workspaceId: workspace.id,
          profileId,
          name: "",
          path: dir,
          createdAt: new Date().toISOString(),
        };
        checkoutNote = run.repository
          ? `no checkout: the pipeline builds a ${run.repository.type || "non-Azure Repos"} repository (${run.repository.name}); this folder holds only the run files.`
          : "no checkout: the run names no repository; this folder holds only the run files.";
        checkout = "logs-only";
      }

      await handle.update({ step: "logs", workspaceId: workspace.id, artifacts: { workspaceId: workspace.id } });
      const written = await writePipelineRunFiles({
        root: workspace.cwd,
        facts,
        checkoutNote,
        fetchLog: (logId) => azure.getBuildStepLog({ connectionId, projectName, buildId, logId }),
      });

      // The agent tab: the workspace's own tab for that agent when it has one, else the template's.
      let panel = workspace.panels.find(
        (item) => !item.launch && parseAgentCommand(item.command)?.provider === agentName,
      );
      if (panel) panel.startup = "manual";
      else {
        panel = {
          id: `panel-${randomUUID()}`,
          title: selected.template.title,
          command: selected.template.command,
          startup: "manual",
          cwd: workspace.cwd,
        };
        workspace.panels = [...workspace.panels, panel];
      }
      if (!workspace.panels.some((item) => item.command === "__files__")) {
        workspace.panels = [
          ...workspace.panels,
          {
            id: `panel-${randomUUID()}`,
            title: "Files",
            command: "__files__",
            cwd: workspace.cwd,
          },
        ];
      }
      workspace.activePanelId = panel.id;
      workspace.name = `${facts.pipelineName} ${facts.buildNumber}`;
      workspace.profileId = profileId;
      if (scratchpad) scratchpad.name = workspace.name;
      const sessionId = createSessionId(workspace.id, panel.id);
      shared.pendingAgentInitialPrompt.set(sessionId, {
        prompt: pipelineAgentPrompt(facts.buildId, facts.pipelineName, facts.buildNumber),
        agentName,
        executable: selected.parsed.executable,
      });
      try {
        await store.mutate((draft: AppState) => {
          assertProfileExists(draft, profileId);
          const live = getAzureSettings(draft).connections.find((item) => item.id === connectionId);
          if (!live || live.enabled === false || String(live.profileId || "default") !== profileId)
            throw new Error("The Azure DevOps connection changed while the agent workspace was being prepared.");
          insertWorkspace(draft.workspaces, workspace, getViewerActiveWorkspaceId(windowId));
          markWorkspaceWorked(draft, workspace.id);
          if (scratchpad) draft.scratchpads = [...(draft.scratchpads || []), scratchpad];
        });
        await handle.update({
          step: "starting",
          workspaceId: workspace.id,
          artifacts: { workspaceId: workspace.id, sessionId, agentName },
        });
        sessions.syncWithState(getState());
        late.syncSessionSignalsWithState();
        broadcastState();
        if (checkout === "worktree") void refreshGit(workspace.id).catch(() => {});
        const startedSession = await sessions.ensureSession(getState(), sessionId);
        if (!startedSession || startedSession.status !== "running")
          throw new Error(
            `The ${agentName} session did not start. Check its CLI installation and sign-in state, then open the workspace "${workspace.name}" and start it there. The run brief and step logs are in ${pipelineRunRelativeDir(buildId)}.`,
          );
      } catch (error) {
        shared.pendingAgentInitialPrompt.delete(sessionId);
        throw error;
      }
      return {
        workspaceId: workspace.id,
        sessionId,
        agentName,
        checkout,
        buildId: facts.buildId,
        pipelineName: facts.pipelineName,
        buildNumber: facts.buildNumber,
        logFiles: written.logFiles,
        launched: true,
      };
    };

    const inputHash = createHash("sha256")
      .update(JSON.stringify({ connectionId, projectName, buildId, profileId }))
      .digest("hex");
    const flight = (async () => {
      const accepted = await late.operations.accept(
        {
          kind: OPERATION_KIND_PIPELINE_AGENT,
          profileId,
          originWorkspaceId,
          idempotencyKey: input.idempotencyKey,
          inputHash,
          initialStep: "reading-run",
          intent: { connectionId, projectName, pipelineId: input.pipelineId, buildId, profileId },
        },
        runner,
      );
      return accepted.replayed
        ? replay(accepted.record)
        : { started: true as const, operationId: accepted.record.operationId, replayed: false };
    })();
    pipelineAgentFlights.set(flightKey, flight);
    try {
      return await flight;
    } finally {
      if (pipelineAgentFlights.get(flightKey) === flight) pipelineAgentFlights.delete(flightKey);
    }
  }
  const jiraDevelopmentFlights = new Map<string, Promise<StartJiraDevelopmentResult>>();
  /**
   * Start development on a Jira issue: a branch workspace (the Azure DevOps / GitHub quick-fix checkout, linked to the
   * issue), the issue with every comment and its attachments under `.strideterm/jira/<KEY>/` of the checkout, and —
   * when one is chosen — an agent tab started on the TASK.md there. Answers at once with an operation id; the outcome
   * comes as `operation:finished`.
   */
  async function startJiraDevelopment(
    input: StartJiraDevelopmentInput,
    windowId?: string,
  ): Promise<StartJiraDevelopmentResult> {
    const profileId = windowId ? getWindowProfileId(windowId) : "default";
    if (!profileId) throw new Error("The calling profile is no longer available.");
    const initialState = getState();
    assertProfileExists(initialState, profileId);
    const { jiraIssueRef, target } = input;
    const jiraConnection = (initialState.settings.integrations.jira?.connections || []).find(
      (item) => item.id === jiraIssueRef.connectionId && item.enabled !== false && item.profileId === profileId,
    );
    if (!jiraConnection) throw new Error("The Jira connection is not available in this profile.");
    // `target.provider` is the workspace-kind vocabulary (`azure` | `github` | `gitlab`).
    const targetProvider = providerFromWorkspaceKind(target.provider);
    if (!targetProvider) throw new Error(`Unknown review provider: ${String(target.provider)}`);
    const providerConnections: Array<{ id: string; enabled?: boolean; profileId?: string }> =
      getProviderSettings(targetProvider, initialState).connections || [];
    const providerConnection = providerConnections.find((item) => item.id === target.connectionId);
    if (
      !providerConnection ||
      providerConnection.enabled === false ||
      String(providerConnection.profileId || "default") !== profileId
    )
      throw new Error(`The ${REVIEW_PROVIDERS[targetProvider].label} connection is not available in this profile.`);
    if (input.agent && !(await selectInstalledAgentTemplate(initialState, input.agent)))
      throw new Error(
        `No installed ${input.agent} tab template is available. Add one in Settings, or start without an agent.`,
      );
    const originWorkspaceId = `jira:${jiraIssueRef.connectionId}:${jiraIssueRef.issueId}`;

    const replay = (record: import("./operation-registry.js").OperationRecord): StartJiraDevelopmentResult => ({
      started: true,
      operationId: record.operationId,
      replayed: true,
      ...(record.finishedAt
        ? {
            outcome: {
              operationId: record.operationId,
              kind: record.kind,
              profileId: record.profileId,
              ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
              finishedAt: record.finishedAt,
              ...(record.status === "succeeded"
                ? { result: record.result || {} }
                : { error: record.error || { code: record.status, message: "Development could not be started." } }),
            },
          }
        : {}),
    });
    const exactRetry = late.operations.findByKey(profileId, originWorkspaceId, input.idempotencyKey);
    if (exactRetry) return replay(exactRetry);
    // One start per issue at a time: a second click while it runs leads to that one.
    const running = late.operations
      .list(profileId)
      .find(
        (record) =>
          record.kind === OPERATION_KIND_JIRA_DEVELOPMENT &&
          record.originWorkspaceId === originWorkspaceId &&
          !record.finishedAt,
      );
    if (running) return replay(running);
    const flightKey = `${profileId}:${originWorkspaceId}`;
    const inFlight = jiraDevelopmentFlights.get(flightKey);
    if (inFlight) return { ...(await inFlight), replayed: true };

    const runner = async (handle: import("./operation-registry.js").OperationHandle) => {
      await handle.update({ step: "checkout" });
      const source = await late.providerHandlers.jiraDevelopmentSource(jiraIssueRef, profileId);
      const linkedPayload = { ...target, holdAgentTabs: true, deferActivation: true };
      const accepted = {
        profileId,
        workItem: { ref: source.issue.ref, summary: source.issue.summary, status: source.issue.status },
      };
      const quickFixCreateWorkspace = {
        "azure-devops": late.providerHandlers.azureQuickFixCreateWorkspace,
        github: late.providerHandlers.githubQuickFixCreateWorkspace,
        gitlab: late.providerHandlers.gitlabQuickFixCreateWorkspace,
        gitea: () => {
          if (target.provider !== "gitea") throw new Error("Expected a Gitea repository.");
          return late.giteaHandlers.giteaQuickFixCreateWorkspace(
            { ...target, holdAgentTabs: true, deferActivation: true },
            windowId,
            accepted,
          );
        },
      }[targetProvider];
      const { workspaceId } = await quickFixCreateWorkspace(linkedPayload, windowId, accepted);
      await handle.update({ step: "issue", workspaceId, artifacts: { workspaceId } });
      const created = getState().workspaces.find((item) => item.id === workspaceId);
      if (!created) throw new Error("The branch workspace disappeared before the Jira issue was copied into it.");
      // The repository the agent is told about: Azure DevOps' name, GitLab's full path, GitHub's `owner/repo`.
      const repository = (() => {
        switch (target.provider) {
          case "azure":
            return target.repositoryName;
          case "gitea":
            return target.repository;
          case "gitlab":
            return target.projectPath;
          case "github":
            return `${target.owner}/${target.repo}`;
          default:
            return assertNever(target);
        }
      })();
      const task =
        input.task ||
        jiraDevelopmentTask(
          {
            issueKey: source.issue.ref.issueKey,
            summary: source.issue.summary,
            branch: target.newBranchName,
            baseBranch: target.baseBranch,
            repository,
          },
          input.mode,
        );
      const runGit = async (args: string[]) =>
        String((await execFileTextImpl("git", args, { cwd: created.cwd, timeout: 60_000 }))?.stdout || "");
      await excludeLocalDir(created.cwd, runGit, JIRA_DEVELOPMENT_DIR);
      const written = await writeJiraIssueFiles({
        root: created.cwd,
        issue: source.issue,
        comments: source.comments,
        commentsTotal: source.commentsTotal,
        task,
        fetchAttachment: (attachment) => source.readAttachment(attachment.id, JIRA_ATTACHMENT_MAX_BYTES),
      });
      const summary = {
        workspaceId,
        issueKey: source.issue.ref.issueKey,
        filesDir: written.relativeDir,
        attachments: written.attachments,
        comments: written.comments,
      };

      const selected = input.agent ? await selectInstalledAgentTemplate(getState(), input.agent) : null;
      if (input.agent && !selected)
        throw new Error(
          `The ${input.agent} tab template is no longer available. The branch workspace and ${written.relativeDir} are ready without it.`,
        );
      let agentPanelId = "";
      await store.mutate((draft: AppState) => {
        const workspace = draft.workspaces.find(
          (item) => item.id === workspaceId && String(item.profileId || "default") === profileId,
        );
        if (!workspace) throw new Error("The branch workspace changed before the agent could be added.");
        if (selected) {
          let panel = workspace.panels.find(
            (item) => !item.launch && parseAgentCommand(item.command)?.provider === selected.parsed.provider,
          );
          if (!panel) {
            panel = {
              id: `panel-${randomUUID()}`,
              title: selected.template.title,
              command: selected.template.command,
              startup: "manual",
              cwd: workspace.cwd,
            };
            workspace.panels = [...workspace.panels, panel];
          }
          const command = agentCommandWithModel(panel.command, selected.parsed.provider as JiraDevelopmentAgent, {
            model: input.model,
            effort: input.effort,
          });
          if (!command) throw new Error(`The ${selected.parsed.provider} tab command could not take the chosen model.`);
          panel.command = command;
          agentPanelId = panel.id;
          workspace.activePanelId = panel.id;
          workspace.activeViewId = createSessionId(workspace.id, panel.id);
        }
        if (!workspace.panels.some((item) => item.command === "__files__")) {
          workspace.panels = [
            ...workspace.panels,
            { id: `panel-${randomUUID()}`, title: "Files", command: "__files__", cwd: workspace.cwd },
          ];
        }
      });
      // The window switches only now: a renderer reads the workspace's active tab when it activates the workspace,
      // so switching at creation showed the quick-fix's first tab (a held agent) instead of the one given the issue.
      const showWorkspace = async () => {
        await store.mutate((draft: AppState) => {
          const workspace = draft.workspaces.find((item) => item.id === workspaceId);
          if (!workspace) return;
          draft.activeWorkspaceId = workspace.id;
          mirrorActivationIntoSlot(draft, windowId, workspace);
        });
        mirrorRemoteViewerWorkspace(windowId, workspaceId);
        broadcastState();
      };
      if (!selected) {
        await showWorkspace();
        return { ...summary, launched: false };
      }
      const agentName = selected.parsed.provider;
      const sessionId = createSessionId(workspaceId, agentPanelId);
      await handle.update({ step: "agent", workspaceId, artifacts: { workspaceId, sessionId, agentName } });
      shared.pendingAgentInitialPrompt.set(sessionId, {
        prompt: jiraDevelopmentKickoff(source.issue.ref.issueKey),
        agentName,
        executable: selected.parsed.executable,
      });
      try {
        sessions.syncWithState(getState());
        late.syncSessionSignalsWithState();
        broadcastState();
        // The quick-fix workspace may already run this agent tab; only a fresh start reads the first message.
        const startedSession = await sessions.restartSession(getState, sessionId);
        if (!startedSession || startedSession.status !== "running")
          throw new Error(
            `The ${agentName} session did not start. Check its CLI installation and sign-in state, then start it in the branch workspace and point it at ${written.relativeDir}/TASK.md.`,
          );
        // Held while the workspace was created; from now on the tab starts with the workspace like any other.
        await store.mutate((draft: AppState) => {
          const panel = draft.workspaces
            .find((item) => item.id === workspaceId)
            ?.panels.find((item) => item.id === agentPanelId);
          if (panel) panel.startup = APP_CONFIG.ui.defaultPanelStartup;
        });
        await showWorkspace();
      } catch (error) {
        shared.pendingAgentInitialPrompt.delete(sessionId);
        throw error;
      }
      return { ...summary, agentName, sessionId, launched: true };
    };

    const inputHash = createHash("sha256")
      .update(
        JSON.stringify({
          jiraIssueRef,
          target,
          agent: input.agent,
          model: input.model || "",
          effort: input.effort || "",
          mode: input.mode || "",
          task: input.task || "",
          profileId,
        }),
      )
      .digest("hex");
    const flight = (async () => {
      const accepted = await late.operations.accept(
        {
          kind: OPERATION_KIND_JIRA_DEVELOPMENT,
          profileId,
          originWorkspaceId,
          idempotencyKey: input.idempotencyKey,
          inputHash,
          initialStep: "checkout",
          intent: {
            jiraIssueRef,
            provider: target.provider,
            connectionId: target.connectionId,
            branch: target.newBranchName,
            agent: input.agent,
            ...(input.model ? { model: input.model } : {}),
            ...(input.effort ? { effort: input.effort } : {}),
            ...(input.mode ? { mode: input.mode } : {}),
            profileId,
          },
        },
        runner,
      );
      return accepted.replayed
        ? replay(accepted.record)
        : { started: true as const, operationId: accepted.record.operationId, replayed: false };
    })();
    jiraDevelopmentFlights.set(flightKey, flight);
    try {
      return await flight;
    } finally {
      if (jiraDevelopmentFlights.get(flightKey) === flight) jiraDevelopmentFlights.delete(flightKey);
    }
  }

  return {
    api: {
      /** The profile a Jira issue pop-out belongs to: the caller's own, and only for one of its Jira workspaces. */
      resolveJiraIssuePopoutProfile(workspaceId: string, windowId: string): string {
        const profileId = getWindowProfileId(windowId);
        if (!profileId) throw new Error("Issue pop-out needs a desktop window.");
        const workspace = getState().workspaces.find((candidate) => candidate.id === workspaceId);
        if (
          !workspace ||
          (workspace.kind !== "jira" && workspace.kind !== "jira-board") ||
          (workspace.profileId || "default") !== profileId
        )
          throw new Error("This Jira workspace is not available in the current profile.");
        return profileId;
      },
      startPipelineAgent(input: StartPipelineAgentInput, windowId?: string) {
        return startPipelineAgent(input, windowId);
      },
      startJiraDevelopment(input: StartJiraDevelopmentInput, windowId?: string) {
        return startJiraDevelopment(input, windowId);
      },
    },
  };
}
