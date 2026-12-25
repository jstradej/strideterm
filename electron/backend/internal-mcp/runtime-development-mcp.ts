import { createHash } from "node:crypto";
import { z } from "zod";
import type { StartIssueDevelopmentInput, StartIssueDevelopmentResult } from "../../shared/issue-development.js";
import type { InternalMcpDevelopmentProvider } from "../../shared/internal-mcp-development.js";
import type { SidebarNotes } from "../../shared/sidebar-notes.js";
import { OPERATION_KIND_JIRA_DEVELOPMENT } from "../../shared/jira-development.js";
import { type WorkspaceState } from "../../shared/types/state.js";
import { OperationIdempotencyConflictError } from "../operation-registry.js";
import type { DevelopmentStartOptions } from "../runtime-development-start.js";
import type { RuntimeInternalMcpCtx } from "../runtime-internal-mcp.js";
import { agentProfileViewerId } from "../viewer-id.js";
import { callerIsolationOf, isolateForCaller } from "./caller-isolation.js";
import { createDevelopmentMcpApi, developmentProviderGranted } from "./development-mcp-api.js";
import { InternalMcpError } from "./errors.js";
import type { InternalMcpGrantContext } from "./internal-mcp-broker.js";
import { jiraUnavailableError } from "./jira-mcp-errors.js";

type Grant = Readonly<InternalMcpGrantContext>;
type IssueSource = StartIssueDevelopmentInput["source"];

const providerSchema = z.enum(["jira", "github", "gitlab", "gitea"]);
const connectionRefSchema = z.object({ connectionId: z.string().min(1) });
const scopeChanged = () =>
  new InternalMcpError("scope_denied", "The development grant or provider connection changed.");

export function createRuntimeDevelopmentMcp(ctx: RuntimeInternalMcpCtx, isGrantLive: (_grant: Grant) => boolean) {
  function connectionsFor(provider: InternalMcpDevelopmentProvider) {
    switch (provider) {
      case "jira":
        return ctx.jiraConnections();
      case "github":
        return ctx.getState().settings.integrations.github?.enabled === false ? [] : ctx.getGitHubConnections();
      case "gitlab":
        return ctx.getGitLabSettings().enabled ? ctx.getGitLabConnections() : [];
      case "gitea":
        return ctx.getGiteaConnections();
    }
  }

  function scopedConnection(grant: Grant, provider: InternalMcpDevelopmentProvider, connectionId: string): unknown {
    if (!developmentProviderGranted(grant, provider)) return undefined;
    return connectionsFor(provider).find(
      (connection) =>
        connection.id === connectionId && connection.enabled && (connection.profileId || "default") === grant.profileId,
    );
  }

  function scopeVersion(
    grant: Grant,
    sourceProvider: InternalMcpDevelopmentProvider,
    sourceId: string,
    targetProvider: InternalMcpDevelopmentProvider,
    targetId: string,
  ) {
    const source = scopedConnection(grant, sourceProvider, sourceId);
    const target = scopedConnection(grant, targetProvider, targetId);
    if (!source || !target) throw scopeChanged();
    return createHash("sha256")
      .update(JSON.stringify([source, target]))
      .digest("hex");
  }

  function assertCurrent(grant: Grant, assertGrant: () => void) {
    assertGrant();
    if (!isGrantLive(grant)) throw scopeChanged();
  }

  function callerWorkspace(grant: Grant, workspaceId = grant.workspaceId) {
    return ctx
      .getState()
      .workspaces.find(
        (workspace) => workspace.id === workspaceId && (workspace.profileId || "default") === grant.profileId,
      );
  }

  function isUnattended(grant: Grant) {
    const workspace = callerWorkspace(grant);
    const parent = workspace?.task && callerWorkspace(grant, workspace.task.parentWorkspaceId);
    return Boolean(workspace?.automation || parent?.automation);
  }

  function assertJudgeAllowed(unattended: boolean, judge: unknown) {
    if (unattended && judge)
      throw new InternalMcpError("start_refused", "Worker and Judge issue development requires an interactive caller.");
  }

  return createDevelopmentMcpApi({
    operations: ctx.operations,
    async resolve(grant, { source, target, ...fields }, assertGrant) {
      assertCurrent(grant, assertGrant);
      assertJudgeAllowed(isUnattended(grant), fields.judge);
      const stamp = () =>
        scopeVersion(grant, source.provider, source.connectionId, target.provider, target.connectionId);
      const initialScope = stamp();
      const checkScope = () => {
        assertCurrent(grant, assertGrant);
        if (stamp() !== initialScope) throw scopeChanged();
      };
      for (const agent of new Set([fields.agent, fields.judge])) {
        if (agent && !(await ctx.selectInstalledAgentTemplate(ctx.getState(), agent)))
          throw new InternalMcpError("provider_unavailable", `No installed ${agent} tab template is available.`);
      }
      checkScope();
      const viewer = agentProfileViewerId(grant.profileId);
      let issueSource: IssueSource | undefined;
      try {
        switch (target.provider) {
          case "github": {
            const result = await ctx.providerHandlers.agentResolveDevelopmentTarget(
              {
                connectionId: target.connectionId,
                destinationRepository: `${target.owner}/${target.repo}`,
                ...(source.provider === "github" && {
                  issue: { repository: source.repository, number: source.number },
                }),
              },
              viewer,
            );
            if (`${result.owner}/${result.repo}`.toLowerCase() !== `${target.owner}/${target.repo}`.toLowerCase())
              throw new InternalMcpError("needs_reprepare", "The GitHub repository was moved or renamed.");
            target = { ...target, owner: result.owner, repo: result.repo };
            if (source.provider === "github") {
              const ref = result.issueRef;
              if (
                !ref ||
                ref.connectionId !== source.connectionId ||
                ref.number !== source.number ||
                ref.repository.toLowerCase() !== source.repository.toLowerCase()
              )
                throw new InternalMcpError(
                  "needs_reprepare",
                  "The GitHub issue no longer matches the selected repository.",
                );
              issueSource = { provider: "github", ...ref };
            }
            break;
          }
          case "gitlab": {
            const { api } = ctx.gitlab.getPublishDeps();
            const { connection, token, project } = await ctx.gitlab.resolveProjectIssueScope(
              target.connectionId,
              Number(target.projectId),
              grant.profileId,
            );
            if (String(project.id) !== target.projectId || project.path_with_namespace !== target.projectPath)
              throw new InternalMcpError("needs_reprepare", "The GitLab project identity changed.");
            checkScope();
            if (source.provider === "gitlab") {
              const issue = await api.getProjectIssue(connection, token, source.projectId, source.iid);
              if (
                Number(issue.iid) !== source.iid ||
                Number(issue.project_id) !== source.projectId ||
                (source.expectedUpdatedAt && issue.updated_at !== source.expectedUpdatedAt)
              )
                throw new InternalMcpError(
                  "needs_reprepare",
                  "The GitLab issue changed. Refresh the issue and try again.",
                );
              issueSource = { ...source, expectedUpdatedAt: String(issue.updated_at) };
            }
            ctx.gitlab.assertProjectIssueScopeUnchanged(target.connectionId, connection, token, target.projectPath);
            break;
          }
          case "gitea": {
            await ctx.gitea.runAsAgent(checkScope, async () => {
              if (target.provider !== "gitea") throw scopeChanged();
              const session = ctx.gitea.session(target.connectionId, grant.profileId);
              const repository = await session.repository(target.repository).get();
              if (repository.full_name.toLowerCase() !== target.repository.toLowerCase())
                throw new InternalMcpError("needs_reprepare", "The Gitea repository was moved or renamed.");
              session.assertCurrent();
              if (source.provider === "gitea") {
                const issue = await session.repository(source.repository).issue(source.number);
                if (issue.pull_request || issue.number !== source.number)
                  throw new InternalMcpError("invalid_request", "Choose a Gitea issue in this repository.");
                issueSource = source;
              }
              session.assertCurrent();
            });
            break;
          }
        }
      } catch (error) {
        if (error instanceof InternalMcpError) throw error;
        throw new InternalMcpError("provider_unavailable", "The selected issue or repository could not be verified.", {
          cause: error,
        });
      }
      checkScope();
      if (source.provider === "jira") {
        const grantConnection = ctx
          .jiraConnections()
          .find(
            (connection) =>
              connection.id === source.connectionId && connection.profileId === grant.profileId && connection.enabled,
          );
        if (!grantConnection) throw scopeChanged();
        const issue = await ctx.jiraManagerForMcp
          .issue(grantConnection, source.issueId, { forceRefresh: true })
          .catch((error: unknown) => {
            throw jiraUnavailableError(error, {
              operation: "jira_start_development",
              connectionId: source.connectionId,
            });
          });
        checkScope();
        if (
          !issue ||
          issue.ref.connectionId !== source.connectionId ||
          issue.ref.issueId !== source.issueId ||
          issue.ref.issueKey !== source.issueKey
        )
          throw new InternalMcpError(
            "needs_reprepare",
            "The Jira issue reference changed. Refresh the issue and try again.",
          );
        return { kind: "jira", input: { ...fields, target, jiraIssueRef: issue.ref }, scopeVersion: initialScope };
      }
      if (!issueSource) throw new InternalMcpError("provider_unavailable", "The issue could not be verified.");
      return { kind: "issue", input: { ...fields, target, source: issueSource }, scopeVersion: initialScope };
    },
    async start(grant, plan, assertGrant) {
      const originalIsolation = callerIsolationOf(callerWorkspace(grant));
      const unattended = isUnattended(grant);
      assertJudgeAllowed(unattended, plan.input.judge);
      const target = plan.input.target;
      const source =
        plan.kind === "jira"
          ? { provider: "jira" as const, connectionId: plan.input.jiraIssueRef.connectionId }
          : plan.input.source;
      const ensureCurrent = () => {
        assertCurrent(grant, assertGrant);
        if (
          target.provider === "azure" ||
          scopeVersion(grant, source.provider, source.connectionId, target.provider, target.connectionId) !==
            plan.scopeVersion ||
          isUnattended(grant) !== unattended ||
          JSON.stringify(callerIsolationOf(callerWorkspace(grant))) !== JSON.stringify(originalIsolation)
        )
          throw scopeChanged();
      };
      ensureCurrent();
      const options: DevelopmentStartOptions = {
        originWorkspaceId: grant.workspaceId,
        suppressActivation: true,
        unattended,
        assertGrant: ensureCurrent,
        limitWorkspace(next: WorkspaceState, existing: boolean) {
          ensureCurrent();
          if (existing)
            throw new InternalMcpError(
              "checkout_conflict",
              "This branch already has a workspace. Open it or choose a new branch.",
            );
          if (originalIsolation) isolateForCaller(next, originalIsolation);
          // Issue material can come from untrusted authors. The new tab only needs its local checkout and context.
          next.internalMcpEnabled = false;
          next.jiraMcpEnabled = false;
          next.githubMcpEnabled = false;
          next.gitlabMcpEnabled = false;
          next.giteaMcpEnabled = false;
          next.sshMcpEnabled = false;
          for (const panel of next.panels) {
            panel.startup = "manual";
            panel.cwd = next.cwd;
            delete panel.sshMcpEnabled;
          }
        },
      };
      const viewer = agentProfileViewerId(grant.profileId);
      try {
        if (plan.kind === "jira")
          return (await ctx.late.returnObj.startJiraDevelopment(
            plan.input,
            viewer,
            options,
          )) as StartIssueDevelopmentResult;
        return (await ctx.late.returnObj.startIssueDevelopment(
          plan.input,
          viewer,
          options,
        )) as StartIssueDevelopmentResult;
      } catch (error) {
        if (error instanceof InternalMcpError) throw error;
        if (error instanceof OperationIdempotencyConflictError)
          throw new InternalMcpError("idempotency_conflict", error.message);
        throw new InternalMcpError(
          "start_refused",
          "Development could not be accepted. Check the branch and agent settings.",
          { cause: error },
        );
      }
    },
    canView(grant, record) {
      const target = providerSchema.safeParse(record.intent.provider);
      const targetId = record.intent.connectionId;
      if (!target.success || typeof targetId !== "string" || !scopedConnection(grant, target.data, targetId))
        return false;
      const jira = record.kind === OPERATION_KIND_JIRA_DEVELOPMENT;
      const source = connectionRefSchema.safeParse(jira ? record.intent.jiraIssueRef : record.intent.source);
      return source.success && Boolean(scopedConnection(grant, jira ? "jira" : target.data, source.data.connectionId));
    },
    async saveContinuation(grant, record, workspaceId, instructions, assertGrant) {
      const ensureCurrent = () => assertCurrent(grant, assertGrant);
      ensureCurrent();
      const scope = { profileId: grant.profileId, workspaceId };
      const viewer = agentProfileViewerId(grant.profileId);
      const noteId = `development-follow-up-${createHash("sha256")
        .update(JSON.stringify([record.operationId, instructions]))
        .digest("hex")}`;
      const readExisting = () => {
        ensureCurrent();
        const notes: SidebarNotes = ctx.late.returnObj.listSidebarNotes(scope, viewer);
        return notes.workspace.some((note) => note.id === noteId);
      };
      try {
        if (!readExisting()) {
          await ctx.late.returnObj.saveSidebarNote(
            {
              ...scope,
              id: noteId,
              expectedRevision: 0,
              text: `Development follow-up for review (${record.operationId})\n\n${instructions}`,
            },
            viewer,
            ensureCurrent,
          );
        }
      } catch (error) {
        if (error instanceof InternalMcpError) throw error;
        // A concurrent retry or an operator edit may have already created this draft.
        if (!readExisting())
          throw new InternalMcpError("start_refused", "The development follow-up could not be saved.");
      }
      return { noteId };
    },
    agentStatus(grant, workspaceId, sessionId) {
      const session = ctx.sessions.sessions.get(sessionId);
      const ownsSession =
        session?.workspaceId === workspaceId &&
        ctx
          .getState()
          .workspaces.some(
            (workspace) => workspace.id === workspaceId && (workspace.profileId || "default") === grant.profileId,
          );
      if (!ownsSession) return { sessionStatus: "unavailable" };
      const signal = session.status === "running" ? ctx.sessionSignals?.get(sessionId) : undefined;
      return {
        sessionStatus: session.status,
        ...(signal && { turnActivity: signal.activity, turnActive: signal.turnActive }),
      };
    },
  });
}
