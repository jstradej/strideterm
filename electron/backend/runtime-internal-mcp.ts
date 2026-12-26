import { createJiraInternalMcpApi, attachmentDirectory, writeManagedAttachment } from "./internal-mcp/jira-mcp-api.js";
import {
  jiraMcpWorkspaceSupported,
  githubMcpWorkspaceSupported,
  internalMcpWorkspaceSupported,
} from "./runtime-context.js";
import path from "node:path";
import { strideDataDir, createSessionId } from "./default-state.js";
import { normalizeJiraAgentAttachmentLimits } from "../shared/jira-agent-attachments.js";
import { randomUUID, createHash } from "node:crypto";
import type { AppState } from "../shared/types/state.js";
import {
  createGitHubInternalMcpApi,
  type GitHubMcpConnection,
  type GitHubDevelopmentFinish,
} from "./internal-mcp/github-mcp-api.js";
import { callerIsolationOf, assertWithinCaller, isolateForCaller } from "./internal-mcp/caller-isolation.js";
import { createRuntimeDevelopmentMcp } from "./internal-mcp/runtime-development-mcp.js";
import type { InternalMcpGrantContext } from "./internal-mcp/internal-mcp-broker.js";
import { createInternalMcpBroker } from "./internal-mcp/internal-mcp-broker.js";
import { createGitLabInternalMcpApi } from "./internal-mcp/gitlab-mcp-api.js";
import { agentViewerId } from "./viewer-id.js";
import { ClientRequestError } from "./shared/client-request-error.js";
import type { GiteaAttachmentData } from "../shared/gitea-requests.js";
import { createAutomationMcpApi } from "./internal-mcp/automation-mcp-api.js";
import { describeAgentAutomation, type AutomationAgentChanges } from "./automations/automation-agent-changes.js";
import { automationActorForGrant } from "./internal-mcp/automation-actor.js";
import { assertAutomationParent } from "./automations/automation-definitions.js";
import { getInternalMcpEligibility } from "../shared/internal-mcp.js";
import type { JiraManager, JiraConnection } from "./jira/jira-manager.js";
import type { AutomationJournal } from "./automations/automation-journal.js";
import type { AutomationCreateKeys } from "./automations/automation-create-keys.js";
import type { createProviderHandlers } from "./runtime-provider-handlers.js";
import type { createGiteaHandlers } from "./runtime-gitea-handlers.js";
import type { createRuntimeTaskAgents } from "./runtime-task-agents.js";
import type { createRuntimeAutomations } from "./runtime-automations.js";
import type { createRuntimeReviewStart } from "./runtime-review-start.js";
import type { createRuntimeProviderManagers } from "./runtime-provider-managers.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { createOperationRegistry } from "./operation-registry.js";
import { excludeLocalDir } from "./pipeline-agent-files.js";
import {
  WORKTREE_TASK_DIR,
  branchTopic,
  newWorktreeTaskPath,
  worktreeTaskMessage,
  writeWorktreeTask,
} from "./worktree-task-file.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeInternalMcpLate {
  readonly returnObj: Untyped;
}

export interface RuntimeInternalMcpCtx {
  late: RuntimeInternalMcpLate;
  getState: () => AppState;
  jiraManagerForMcp: JiraManager;
  jiraConnections: () => JiraConnection[];
  store: Untyped;
  broadcastState: () => void;
  providerHandlers: ReturnType<typeof createProviderHandlers>;
  getGitHubConnections: ReturnType<typeof createRuntimeProviderManagers>["getGitHubConnections"];
  getWindowProfileId: (windowId: string | undefined) => string | null;
  operations: ReturnType<typeof createOperationRegistry>;
  selectInstalledAgentTemplate: ReturnType<typeof createRuntimeReviewStart>["selectInstalledAgentTemplate"];
  shared: RuntimeSharedState;
  sessions: Untyped;
  sessionSignals?: ReadonlyMap<string, { activity: string; turnActive: boolean }>;
  syncSessionSignalsWithState: () => void;
  taskService: ReturnType<ReturnType<typeof createRuntimeTaskAgents>["createRuntimeTaskService"]>;
  gitlab: ReturnType<typeof createRuntimeProviderManagers>["gitlab"];
  getGitLabSettings: ReturnType<typeof createRuntimeProviderManagers>["getGitLabSettings"];
  getGitLabConnections: ReturnType<typeof createRuntimeProviderManagers>["getGitLabConnections"];
  gitea: ReturnType<typeof createRuntimeProviderManagers>["gitea"];
  getGiteaConnections: ReturnType<typeof createRuntimeProviderManagers>["getGiteaConnections"];
  giteaHandlers: ReturnType<typeof createGiteaHandlers>;
  automationJournal: AutomationJournal;
  automationAgentChanges: AutomationAgentChanges;
  automationCreateKeys: AutomationCreateKeys;
  automationDefinitionsFor: ReturnType<typeof createRuntimeAutomations>["automationDefinitionsFor"];
  execFileTextImpl: (...args: Untyped[]) => Untyped;
  /** The OS whose command line an agent's first message has to survive. */
  platform?: NodeJS.Platform;
}

export function createRuntimeInternalMcp(ctx: RuntimeInternalMcpCtx) {
  const {
    late,
    getState,
    jiraManagerForMcp,
    jiraConnections,
    store,
    broadcastState,
    providerHandlers,
    getGitHubConnections,
    getWindowProfileId,
    operations,
    selectInstalledAgentTemplate,
    shared,
    sessions,
    syncSessionSignalsWithState,
    taskService,
    gitlab,
    getGitLabSettings,
    getGitLabConnections,
    gitea,
    getGiteaConnections,
    giteaHandlers,
    automationJournal,
    automationAgentChanges,
    automationCreateKeys,
    automationDefinitionsFor,
    execFileTextImpl,
    platform = process.platform,
  } = ctx;
  const findGrantWorkspace = (scope: { profileId: string; workspaceId: string }) => {
    const workspace = getState().workspaces.find((item) => item.id === scope.workspaceId);
    return workspace && String(workspace.profileId || "default") === scope.profileId ? workspace : undefined;
  };
  const jiraMcpApi = createJiraInternalMcpApi({
    manager: jiraManagerForMcp,
    listConnections: (scope) => jiraConnections().filter((item) => item.profileId === scope.profileId && item.enabled),
    resolveConnection: async (_scope, connectionId) => jiraConnections().find((item) => item.id === connectionId),
    authorizeConnection: async (scope, connectionId) => {
      const workspace = findGrantWorkspace(scope);
      return Boolean(
        workspace &&
        workspace.jiraMcpEnabled === true &&
        jiraMcpWorkspaceSupported(workspace) &&
        jiraConnections().some(
          (connection) =>
            connection.id === connectionId && connection.profileId === scope.profileId && connection.enabled,
        ),
      );
    },
    authorizeIssue: async (scope, connectionId, issueIdOrKey) => {
      const workspace = findGrantWorkspace(scope);
      return Boolean(
        workspace?.jiraMcpEnabled === true &&
        jiraConnections().some(
          (item) => item.id === connectionId && item.profileId === scope.profileId && item.enabled,
        ) &&
        /^[A-Za-z0-9_-]{1,128}$/.test(issueIdOrKey),
      );
    },
    managedDataRoot: async () => path.join(strideDataDir(), "agent-data"),
    attachmentFolderLimits: () =>
      normalizeJiraAgentAttachmentLimits(getState().settings.integrations.jira?.agentAttachments),
    saveCommentDraft: async (scope, input) => {
      const draftId = randomUUID();
      const createdAt = new Date().toISOString();
      const connection = jiraConnections().find(
        (item) => item.id === input.connectionId && item.profileId === scope.profileId && item.enabled,
      );
      if (!connection) throw new Error("Jira connection is no longer available.");
      const issue = await jiraManagerForMcp.issue(connection, input.issueId);
      await store.mutate((draft: AppState) => {
        const activeConnection = (draft.settings.integrations.jira?.connections || []).find(
          (item) => item.id === input.connectionId && item.profileId === scope.profileId && item.enabled,
        );
        if (!activeConnection) throw new Error("Jira connection is no longer enabled in this profile.");
        const workspace = draft.workspaces.find(
          (item) => item.id === scope.workspaceId && String(item.profileId || "default") === scope.profileId,
        );
        if (!workspace?.jiraMcpEnabled) throw new Error("Jira MCP is no longer enabled for this workspace.");
        const drafts = workspace.jiraMcpCommentDrafts || (workspace.jiraMcpCommentDrafts = []);
        drafts.push({
          id: draftId,
          ref: issue.ref,
          body: input.body,
          sourceWorkspaceId: workspace.id,
          createdAt,
        });
        if (drafts.length > 100) drafts.splice(0, drafts.length - 100);
      });
      broadcastState();
      return { draftId, createdAt };
    },
  });
  const githubMcpApi = createGitHubInternalMcpApi({
    handlers: providerHandlers as unknown as Parameters<typeof createGitHubInternalMcpApi>[0]["handlers"],
    connections: () => getGitHubConnections(getState()) as unknown as GitHubMcpConnection[],
    viewerProfile: getWindowProfileId,
    operations,
    log,
    managedDataRoot: () => path.join(strideDataDir(), "agent-data"),
    attachmentFolderLimits: () =>
      normalizeJiraAgentAttachmentLimits(getState().settings.integrations.jira?.agentAttachments),
    workspaceRoots: (scope) => {
      const workspace = findGrantWorkspace(scope);
      return workspace ? [...new Set([workspace.cwd, ...(workspace.gitRoots || [])].filter(Boolean))] : [];
    },
    callerFlags: (scope) => {
      const workspace = findGrantWorkspace(scope);
      const parent = workspace?.task
        ? getState().workspaces.find((item) => item.id === workspace.task!.parentWorkspaceId)
        : undefined;
      return {
        githubMcpEnabled: workspace?.githubMcpEnabled === true,
        jiraMcpEnabled: workspace?.jiraMcpEnabled === true,
        unattended: Boolean(workspace?.automation || parent?.automation),
        isolation: callerIsolationOf(workspace),
      };
    },
    finishDevelopment: finishGitHubMcpDevelopment,
  });
  /**
   * Finishes a development workspace the internal MCP started: applies the narrowed tool flags (only to a workspace it created), then starts the
   * agent if one was asked for. An unattended caller (an automation run) gets the CLI's one-shot mode: nobody is
   * there to answer its folder-trust dialog, and strIDEterm never answers it (see CLAUDE.md, Agent consent).
   */
  async function finishGitHubMcpDevelopment(
    input: GitHubDevelopmentFinish,
  ): Promise<{ path: string; agentRunId?: string }> {
    let cwd = "";
    await store.mutate((draft: AppState) => {
      const workspace = draft.workspaces.find(
        (item) => item.id === input.workspaceId && (item.profileId || "default") === input.profileId,
      );
      if (!workspace) throw new Error("The development workspace is unavailable.");
      // The caller may have been isolated only after the workspace was saved.
      if (input.isolation) (input.resumed ? assertWithinCaller : isolateForCaller)(workspace, input.isolation);
      // A workspace this operation created starts from what the caller holds. One that already existed is the user's:
      // its flags may only be narrowed here (stored && requested), never switched on.
      workspace.githubMcpEnabled =
        githubMcpWorkspaceSupported(workspace) &&
        input.githubMcpEnabled &&
        (!input.resumed || workspace.githubMcpEnabled === true);
      workspace.jiraMcpEnabled =
        jiraMcpWorkspaceSupported(workspace) &&
        input.jiraMcpEnabled &&
        (!input.resumed || workspace.jiraMcpEnabled === true);
      cwd = workspace.cwd;
    });
    if (!input.agent || !input.prompt) return { path: cwd };
    const selected = await selectInstalledAgentTemplate(getState(), input.agent);
    if (!selected) {
      throw new Error(`The ${input.agent} tab template or executable is unavailable. The workspace is ready.`);
    }
    let prompt = input.prompt;
    // Gemini refuses to read a file the repository ignores, so it gets the text itself where no cmd.exe reads it.
    if (input.agent !== "gemini" || platform === "win32") {
      const taskPath = newWorktreeTaskPath();
      const runGit = async (args: string[]) =>
        String((await execFileTextImpl("git", args, { cwd, timeout: 60_000 }))?.stdout || "");
      await excludeLocalDir(cwd, runGit, WORKTREE_TASK_DIR);
      writeWorktreeTask(cwd, taskPath, prompt);
      prompt = worktreeTaskMessage(
        taskPath,
        input.taskText ?? branchTopic(input.branch, input.issueNumber),
        input.issueNumber,
      );
    }
    const panelId = `panel-${randomUUID()}`;
    const sessionId = createSessionId(input.workspaceId, panelId);
    await store.mutate((draft: AppState) => {
      const workspace = draft.workspaces.find(
        (item) => item.id === input.workspaceId && (item.profileId || "default") === input.profileId,
      );
      if (!workspace) throw new Error("The development workspace changed before its agent could start.");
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
      prompt,
      agentName: selected.parsed.provider,
      executable: selected.parsed.executable,
      ...(input.unattended ? { unattended: true } : {}),
    };
    shared.pendingAgentInitialPrompt.set(sessionId, pending);
    try {
      sessions.syncWithState(getState());
      syncSessionSignalsWithState();
      broadcastState();
      const session = await sessions.restartSession(getState, sessionId);
      if (!session || (!input.unattended && session.status !== "running")) {
        throw new Error(`The ${input.agent} session did not start. The workspace is ready.`);
      }
    } finally {
      if (shared.pendingAgentInitialPrompt.get(sessionId) === pending)
        shared.pendingAgentInitialPrompt.delete(sessionId);
    }
    return { path: cwd, agentRunId: sessionId };
  }

  function isGrantLive(grant: Readonly<InternalMcpGrantContext>): boolean {
    const state = getState();
    const workspace = state.workspaces.find((item) => item.id === grant.workspaceId);
    const panel = workspace?.panels.find((item) => item.id === grant.panelId);
    const session = sessions.sessions.get(grant.sessionId);
    return Boolean(
      workspace &&
      String(workspace.profileId || "default") === grant.profileId &&
      state.profiles.some((profile) => profile.id === grant.profileId) &&
      ((grant.giteaEnabled === true && workspace.giteaMcpEnabled === true && githubMcpWorkspaceSupported(workspace)) ||
        (grant.tasksEnabled === true &&
          workspace.internalMcpEnabled === true &&
          internalMcpWorkspaceSupported(workspace)) ||
        (grant.jiraEnabled === true && workspace.jiraMcpEnabled === true && jiraMcpWorkspaceSupported(workspace)) ||
        (grant.githubEnabled === true &&
          workspace.githubMcpEnabled === true &&
          githubMcpWorkspaceSupported(workspace)) ||
        (grant.gitlabEnabled === true &&
          workspace.gitlabMcpEnabled === true &&
          jiraMcpWorkspaceSupported(workspace))) &&
      grant.tasksEnabled === (workspace.internalMcpEnabled === true) &&
      grant.jiraEnabled === (workspace.jiraMcpEnabled === true) &&
      (grant.githubEnabled === true) === (workspace.githubMcpEnabled === true) &&
      (grant.gitlabEnabled === true) === (workspace.gitlabMcpEnabled === true) &&
      (grant.giteaEnabled === true) === (workspace.giteaMcpEnabled === true) &&
      panel &&
      !panel.launch &&
      panel.command === grant.command &&
      getInternalMcpEligibility(panel.command).supported &&
      session?.status === "running" &&
      session.workspaceId === grant.workspaceId &&
      session.panelId === grant.panelId &&
      session.kind !== "ssh",
    );
  }

  async function startBroker(): Promise<void> {
    const giteaAttachmentLocks = new Map<string, Promise<void>>();
    shared.internalMcpBroker = createInternalMcpBroker({
      service: taskService,
      jira: jiraMcpApi,
      github: githubMcpApi,
      gitlab: createGitLabInternalMcpApi({
        manager: gitlab,
        connections: () => (getGitLabSettings().enabled ? getGitLabConnections() : []),
        onWrite: (metadata) => log.info("gitlab mcp write", metadata),
      }),
      gitea: async (grant, command, ensureGrant) => {
        const viewer = agentViewerId(grant.sessionId);
        const assertGrant = () => {
          ensureGrant();
          const workspace = getState().workspaces.find((candidate) => candidate.id === grant.workspaceId);
          if (
            getWindowProfileId(viewer) !== grant.profileId ||
            !workspace?.giteaMcpEnabled ||
            !githubMcpWorkspaceSupported(workspace)
          )
            throw new ClientRequestError("The Gitea agent grant is no longer active.", 403);
        };
        return gitea.runAsAgent(assertGrant, async () => {
          if (!command) {
            return getGiteaConnections()
              .filter((connection) => connection.enabled && connection.profileId === grant.profileId)
              .map(({ id, label, hostUrl, currentUserLogin, repositoryFilters }) => ({
                id,
                label,
                hostUrl,
                currentUserLogin,
                repositoryFilters,
              }));
          }
          if (command.operation === "create-pull" && command.workspaceId !== grant.workspaceId) {
            throw new ClientRequestError("Gitea tools can create pull requests only from their own checkout.", 403);
          }
          if (command.operation === "quickfix") {
            const result = await giteaHandlers.giteaQuickFixCreateWorkspace(
              { ...command, deferActivation: true, holdAgentTabs: true },
              viewer,
            );
            return { workspaceId: result.workspaceId };
          }
          const result = await giteaHandlers.giteaRequest(command, viewer);
          assertGrant();
          if (command.operation === "get-issue-attachment") {
            const asset = result as GiteaAttachmentData;
            const name = asset.fileName
              .replace(/[^A-Za-z0-9._ -]/gu, "_")
              .slice(0, 100)
              .replace(/[. ]+$/u, "");
            const fileName = `gitea-${command.attachmentId}-${randomUUID().slice(0, 8)}-${name || "attachment.bin"}`;
            const root = await attachmentDirectory(
              grant,
              async () => path.join(strideDataDir(), "agent-data"),
              "gitea-attachments",
            );
            const filePath = path.join(root, fileName);
            const limits = normalizeJiraAgentAttachmentLimits(getState().settings.integrations.jira?.agentAttachments);
            assertGrant();
            await writeManagedAttachment({
              root,
              target: filePath,
              bytes: Buffer.from(asset.data, "base64"),
              limits: { maxFiles: limits.maxFiles, maxBytes: limits.maxMegabytes * 1024 * 1024 },
              locks: giteaAttachmentLocks,
              assertGrant,
              limitHint: "Adjust the agent attachment folder limit in Settings → Jira.",
            });
            return { fileName, filePath, mediaType: asset.contentType, sizeBytes: asset.size };
          }
          return result;
        });
      },
      automation: createAutomationMcpApi({
        getState,
        snapshot: () => shared.automationsSnapshot(),
        journal: automationJournal,
        delete: async (grant, workspaceId, assertCurrent) => {
          const workspace = getState().workspaces.find((item) => item.id === workspaceId);
          if (!workspace?.automation) throw new Error("Automation is no longer available");
          const name = workspace.name;
          const summary = describeAgentAutomation(workspace.automation);
          await late.returnObj.deleteWorkspace(workspaceId, {}, undefined, {
            profileId: grant.profileId,
            parentId: grant.workspaceId,
            assertGrant: assertCurrent,
          });
          await automationAgentChanges.append({
            workspaceId,
            profileId: grant.profileId,
            workspaceName: name,
            action: "deleted",
            summary,
          });
          log.info("automation agent change", { workspaceId, profileId: grant.profileId, action: "deleted" });
          broadcastState();
        },
        create: async (grant, input, assertCurrent) => {
          assertCurrent();
          if (input.gitlabMcpEnabled === true && !grant.gitlabEnabled)
            throw new Error("GitLab tools are not enabled for this session.");
          const actor = automationActorForGrant(grant);
          if (input.checkout?.mode === "worktree") {
            return late.returnObj.createAutomation({ ...input, parentWorkspaceId: grant.workspaceId }, undefined, {
              actor,
              profileId: grant.profileId,
              parentWorkspaceId: grant.workspaceId,
              assertGrant: assertCurrent,
            });
          }
          if (!shared.automationCreateKeysAvailable) throw new Error("Automation creation history is unavailable");
          const parent = getState().workspaces.find((item) => item.id === grant.workspaceId);
          assertAutomationParent(parent);
          const parentCwd = parent.cwd;
          const hash = createHash("sha256")
            .update(JSON.stringify({ input, canSkipPermissions: actor.canSkipPermissions === true }))
            .digest("hex");
          const workspaceId = await automationCreateKeys.create(
            grant.profileId,
            grant.workspaceId,
            input.idempotencyKey,
            hash,
            async (reservedId) => {
              await automationDefinitionsFor(undefined, grant.profileId, grant.workspaceId, assertCurrent).create(
                grant.workspaceId,
                input.name,
                input.definition,
                actor,
                input.isolated === true,
                {
                  jiraMcpEnabled: input.jiraMcpEnabled,
                  githubMcpEnabled: input.githubMcpEnabled,
                  gitlabMcpEnabled: input.gitlabMcpEnabled,
                  sshMcpEnabled: input.sshMcpEnabled,
                },
                { workspaceId: reservedId, cwd: parentCwd, parentCwd, profileId: grant.profileId },
              );
              const workspace = getState().workspaces.find((item) => item.id === reservedId);
              if (!workspace?.automation) throw new Error("Automation is no longer available");
              await automationAgentChanges.append({
                workspaceId: reservedId,
                profileId: grant.profileId,
                workspaceName: workspace.name,
                action: "created",
                summary: describeAgentAutomation(workspace.automation),
              });
              log.info("automation agent change", {
                workspaceId: reservedId,
                profileId: grant.profileId,
                action: "created",
              });
              broadcastState();
            },
          );
          assertCurrent();
          return { workspaceId };
        },
        runNow: async (input, assertCurrent) => ({
          runId: await shared.automationRunner!.fire(
            input.workspaceId,
            { type: "manual" },
            undefined,
            input.idempotencyKey,
            assertCurrent,
          ),
        }),
        stopRun: async (input, assertCurrent) => {
          await shared.automationRunner!.stop(input.workspaceId, input.runId, assertCurrent);
        },
        update: async (grant, input, assertCurrent) => {
          if (input.gitlabMcpEnabled === true && !grant.gitlabEnabled)
            throw new Error("GitLab tools are not enabled for this session.");
          await automationDefinitionsFor(undefined, grant.profileId, grant.workspaceId, assertCurrent).update(
            input.workspaceId,
            input.expectedUpdatedAt,
            input.definition,
            automationActorForGrant(grant),
            {
              name: input.name,
              isolated: input.isolated,
              jiraMcpEnabled: input.jiraMcpEnabled,
              githubMcpEnabled: input.githubMcpEnabled,
              gitlabMcpEnabled: input.gitlabMcpEnabled,
              sshMcpEnabled: input.sshMcpEnabled,
            },
          );
          const workspace = getState().workspaces.find((item) => item.id === input.workspaceId);
          if (!workspace?.automation) throw new Error("Automation is no longer available");
          await automationAgentChanges.append({
            workspaceId: workspace.id,
            profileId: grant.profileId,
            workspaceName: workspace.name,
            action: "updated",
            summary: describeAgentAutomation(workspace.automation),
          });
          log.info("automation agent change", {
            workspaceId: workspace.id,
            profileId: grant.profileId,
            action: "updated",
          });
          broadcastState();
        },
        setEnabled: async (grant, input, assertCurrent) => {
          const before = getState().workspaces.find((item) => item.id === input.workspaceId)?.automation?.enabled;
          await automationDefinitionsFor(undefined, grant.profileId, grant.workspaceId, assertCurrent).setEnabled(
            input.workspaceId,
            input.enabled,
            input.expectedUpdatedAt,
          );
          if (before === input.enabled) return;
          const workspace = getState().workspaces.find((item) => item.id === input.workspaceId);
          if (!workspace?.automation) throw new Error("Automation is no longer available");
          const action = input.enabled ? "enabled" : "disabled";
          await automationAgentChanges.append({
            workspaceId: workspace.id,
            profileId: grant.profileId,
            workspaceName: workspace.name,
            action,
            summary: describeAgentAutomation(workspace.automation),
          });
          log.info("automation agent change", { workspaceId: workspace.id, profileId: grant.profileId, action });
          broadcastState();
        },
      }),
      onError: (message, details) => log.warn(message, details),
      isGrantLive,
      development: createRuntimeDevelopmentMcp(ctx, isGrantLive),
    });
    await shared.internalMcpBroker.start();
  }

  return {
    startBroker,
  };
}
