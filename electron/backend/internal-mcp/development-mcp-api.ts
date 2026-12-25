import { randomUUID } from "node:crypto";
import type { OperationRecord, OperationRegistry } from "../operation-registry.js";
import { OPERATION_KIND_ISSUE_DEVELOPMENT, type StartIssueDevelopmentInput } from "../../shared/issue-development.js";
import {
  OPERATION_KIND_JIRA_DEVELOPMENT,
  type StartJiraDevelopmentInput,
  type StartJiraDevelopmentResult,
} from "../../shared/jira-development.js";
import type {
  InternalMcpDevelopmentPrepareInput,
  InternalMcpDevelopmentProvider,
  InternalMcpDevelopmentRequest,
} from "../../shared/internal-mcp-development.js";
import type { InternalMcpGrantContext } from "./internal-mcp-broker.js";
import { InternalMcpError } from "./errors.js";

const PREPARATION_TTL_MS = 15 * 60_000;
const MAX_PREPARATIONS = 128;
const MAX_PREPARATIONS_PER_TAB = 8;

type Grant = Readonly<InternalMcpGrantContext>;
type ResolvedPlan = { scopeVersion: string } & (
  | { kind: "jira"; input: Omit<StartJiraDevelopmentInput, "idempotencyKey"> }
  | { kind: "issue"; input: Omit<StartIssueDevelopmentInput, "idempotencyKey"> }
);
type StartPlan = { scopeVersion: string } & (
  { kind: "jira"; input: StartJiraDevelopmentInput } | { kind: "issue"; input: StartIssueDevelopmentInput }
);
type AgentStatus = { sessionStatus: string; turnActivity?: string; turnActive?: boolean };

interface Preparation {
  profileId: string;
  sessionId: string;
  workspaceId: string;
  expiresAt: number;
  proposed: InternalMcpDevelopmentPrepareInput;
  resolved: ResolvedPlan;
  confirmationRequired: boolean;
  startKey?: string;
}

export interface DevelopmentInternalMcpApi {
  execute(_grant: Grant, _request: InternalMcpDevelopmentRequest, _assertGrant: () => void): Promise<unknown>;
}

export interface DevelopmentMcpOptions {
  operations: Pick<OperationRegistry, "get" | "list">;
  resolve(_grant: Grant, _input: InternalMcpDevelopmentPrepareInput, _assertGrant: () => void): Promise<ResolvedPlan>;
  start(_grant: Grant, _plan: StartPlan, _assertGrant: () => void): Promise<StartJiraDevelopmentResult>;
  agentStatus(_grant: Grant, _workspaceId: string, _sessionId: string): AgentStatus;
  canView(_grant: Grant, _record: OperationRecord): boolean;
  saveContinuation(
    _grant: Grant,
    _record: OperationRecord,
    _workspaceId: string,
    _instructions: string,
    _assertGrant: () => void,
  ): Promise<{ noteId: string }>;
  now?: () => number;
}

export function developmentProviderGranted(grant: Grant, provider: InternalMcpDevelopmentProvider): boolean {
  switch (provider) {
    case "jira":
      return grant.jiraEnabled === true;
    case "github":
      return grant.githubEnabled === true;
    case "gitlab":
      return grant.gitlabEnabled === true;
    case "gitea":
      return grant.giteaEnabled === true;
  }
}

function assertProviders(grant: Grant, { source, target }: InternalMcpDevelopmentPrepareInput): boolean {
  if (!developmentProviderGranted(grant, source.provider) || !developmentProviderGranted(grant, target.provider))
    throw new InternalMcpError("scope_denied", "The issue and destination both need a provider grant on this tab.");
  if (target.initialCommit && target.baseBranch !== target.newBranchName)
    throw new InternalMcpError("invalid_request", "Use the same base and new branch for an initial commit.");
  if (source.provider === "jira") return false;
  if (target.provider !== source.provider || target.connectionId !== source.connectionId) {
    throw new InternalMcpError(
      "scope_denied",
      "The destination must use the same provider and connection as the issue.",
    );
  }
  if (
    (source.provider === "gitlab" && target.provider === "gitlab" && String(source.projectId) !== target.projectId) ||
    (source.provider === "gitea" &&
      target.provider === "gitea" &&
      source.repository.toLowerCase() !== target.repository.toLowerCase())
  ) {
    throw new InternalMcpError("scope_denied", "Choose the issue's own repository.");
  }
  return (
    source.provider === "github" &&
    target.provider === "github" &&
    source.repository.toLowerCase() !== `${target.owner}/${target.repo}`.toLowerCase()
  );
}

function destination(target: InternalMcpDevelopmentPrepareInput["target"]) {
  switch (target.provider) {
    case "github":
      return `${target.owner}/${target.repo}`;
    case "gitlab":
      return target.projectPath;
    case "gitea":
      return target.repository;
  }
}

const hiddenOperation = () => new InternalMcpError("operation_not_found", "No development run in this workspace.");

export function createDevelopmentMcpApi(options: DevelopmentMcpOptions): DevelopmentInternalMcpApi {
  const preparations = new Map<string, Preparation>();
  const now = options.now ?? Date.now;
  const isOwnedRecord = (grant: Grant, record: OperationRecord) =>
    record.profileId === grant.profileId &&
    record.originWorkspaceId === grant.workspaceId &&
    record.intent.actor === "internal-mcp" &&
    (record.kind === OPERATION_KIND_ISSUE_DEVELOPMENT || record.kind === OPERATION_KIND_JIRA_DEVELOPMENT) &&
    options.canView(grant, record);

  const get = (grant: Grant, operationId: string) => {
    const record = options.operations.get(operationId, grant.profileId);
    if (!record || !isOwnedRecord(grant, record)) throw hiddenOperation();
    return record;
  };

  function view(grant: Grant, record: OperationRecord) {
    // A failed launch can still have saved a checkout and a panel. Only check the
    // session belonging to this operation's recorded workspace.
    const workspaceId = typeof record.result?.workspaceId === "string" ? record.result.workspaceId : record.workspaceId;
    const sessionId = record.result?.sessionId || record.artifacts.sessionId;
    const agent = record.result?.agentName || record.artifacts.agentName || record.intent.agent;
    const agentStatus =
      workspaceId && typeof sessionId === "string" ? options.agentStatus(grant, workspaceId, sessionId) : undefined;
    return {
      operationId: record.operationId,
      startStatus: record.status,
      step: record.step,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(record.finishedAt && { finishedAt: record.finishedAt }),
      source: record.intent.source ?? record.intent.jiraIssueRef,
      branch: record.intent.branch,
      ...(workspaceId && { workspaceId }),
      ...(typeof record.result?.branchWorkspaceId === "string" && {
        branchWorkspaceId: record.result.branchWorkspaceId,
      }),
      ...(typeof record.result?.filesDir === "string" && { filesDir: record.result.filesDir }),
      ...(typeof agent === "string" && { agent }),
      ...(typeof sessionId === "string" && { sessionId }),
      ...(agentStatus && { agentStatus }),
      ...(record.error && { error: { code: record.error.code, message: record.error.message } }),
    };
  }

  async function start(grant: Grant, request: ResolvedPlan, key: string, confirm: boolean, assertGrant: () => void) {
    assertGrant();
    const result = await options.start(
      grant,
      request.kind === "jira"
        ? { kind: "jira", scopeVersion: request.scopeVersion, input: { ...request.input, idempotencyKey: key } }
        : {
            kind: "issue",
            scopeVersion: request.scopeVersion,
            input: { ...request.input, ...(confirm && { confirmDifferentRepository: true }), idempotencyKey: key },
          },
      assertGrant,
    );
    const record = get(grant, result.operationId);
    return { ...view(grant, record), replayed: result.replayed };
  }

  async function execute(grant: Grant, request: InternalMcpDevelopmentRequest, assertGrant: () => void) {
    if (!grant.tasksEnabled) throw new InternalMcpError("scope_denied", "Enable task tools to use issue development.");
    assertGrant();
    switch (request.operation) {
      case "development_prepare": {
        const proposed = request.input;
        const confirmationRequired = assertProviders(grant, proposed);
        const resolved = await options.resolve(grant, proposed, assertGrant);
        assertGrant();
        for (const [id, prep] of preparations) {
          if (prep.expiresAt <= now()) preparations.delete(id);
        }
        const sameTab = [...preparations].filter(
          ([, prep]) =>
            prep.profileId === grant.profileId &&
            prep.workspaceId === grant.workspaceId &&
            prep.sessionId === grant.sessionId,
        );
        if (sameTab.length >= MAX_PREPARATIONS_PER_TAB) preparations.delete(sameTab[0][0]);
        if (preparations.size >= MAX_PREPARATIONS) preparations.delete(preparations.keys().next().value!);
        const preparationId = randomUUID();
        const expiresAt = now() + PREPARATION_TTL_MS;
        preparations.set(preparationId, {
          profileId: grant.profileId,
          workspaceId: grant.workspaceId,
          sessionId: grant.sessionId,
          expiresAt,
          proposed,
          resolved,
          confirmationRequired,
        });
        const { target, agent, judge, model, effort, mode, task } = resolved.input;
        if (target.provider === "azure")
          throw new InternalMcpError("scope_denied", "Azure destinations require the desktop.");
        return {
          preparationId,
          expiresAt: new Date(expiresAt).toISOString(),
          source:
            resolved.kind === "jira" ? { provider: "jira", ...resolved.input.jiraIssueRef } : resolved.input.source,
          destination: {
            provider: target.provider,
            connectionId: target.connectionId,
            repository: destination(target),
            baseBranch: target.baseBranch,
            branch: target.newBranchName,
            ...(target.initialCommit && { initialCommit: true }),
          },
          agent,
          judge,
          model,
          effort,
          mode: mode ?? "analyze",
          task,
          confirmDifferentRepositoryRequired: confirmationRequired,
        };
      }
      case "development_start": {
        const prep = preparations.get(request.input.preparationId);
        if (
          !prep ||
          prep.profileId !== grant.profileId ||
          prep.workspaceId !== grant.workspaceId ||
          prep.sessionId !== grant.sessionId ||
          prep.expiresAt <= now()
        )
          throw new InternalMcpError("preparation_not_found", "Prepare development again in this tab.");
        assertProviders(grant, prep.proposed);
        if (prep.confirmationRequired && request.input.confirmDifferentRepository !== true)
          throw new InternalMcpError("start_refused", "Confirm the different repository before starting.");
        const current = await options.resolve(grant, prep.proposed, assertGrant);
        if (JSON.stringify(current) !== JSON.stringify(prep.resolved))
          throw new InternalMcpError("needs_reprepare", "The issue or destination changed. Prepare development again.");
        if (prep.startKey !== undefined && prep.startKey !== request.input.idempotencyKey)
          throw new InternalMcpError("idempotency_conflict", "This preparation is bound to the first start's key.");
        prep.startKey = request.input.idempotencyKey;
        return start(grant, current, prep.startKey, prep.confirmationRequired, assertGrant);
      }
      case "jira_start_development": {
        const { jiraIssueRef, confirm, idempotencyKey, ...fields } = request.input;
        if (confirm !== true) throw new InternalMcpError("start_refused", "Confirm the Jira development plan first.");
        const proposed: InternalMcpDevelopmentPrepareInput = {
          ...fields,
          source: { provider: "jira", ...jiraIssueRef },
        };
        assertProviders(grant, proposed);
        return start(grant, await options.resolve(grant, proposed, assertGrant), idempotencyKey, false, assertGrant);
      }
      case "development_get":
        return view(grant, get(grant, request.input.operationId));
      case "development_list":
        return {
          runs: options.operations
            .list(grant.profileId)
            .filter((record) => isOwnedRecord(grant, record))
            .slice(0, request.input.limit ?? 20)
            .map((record) => view(grant, record)),
        };
      case "development_continue": {
        const record = get(grant, request.input.operationId);
        const workspaceId = view(grant, record).workspaceId;
        if (!workspaceId || record.status === "running" || record.status === "accepted")
          throw new InternalMcpError(
            "preparation_not_ready",
            "Wait for development setup to finish and provide a workspace.",
          );
        const ensureCurrent = () => {
          assertGrant();
          if (get(grant, record.operationId) !== record) throw hiddenOperation();
        };
        const { noteId } = await options.saveContinuation(
          grant,
          record,
          workspaceId,
          request.input.instructions,
          ensureCurrent,
        );
        return {
          operationId: record.operationId,
          workspaceId,
          noteId,
          status: "operator_review",
          draft: request.input.instructions,
          nextAction: "Open the development workspace's Sidebar Notes to review and deliver the follow-up.",
        };
      }
    }
  }

  return { execute };
}
