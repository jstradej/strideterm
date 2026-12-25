import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { StartIssueDevelopmentInput } from "../../shared/issue-development.js";
import { OPERATION_KIND_ISSUE_DEVELOPMENT } from "../../shared/issue-development.js";
import type { AppState, WorkspaceState } from "../../shared/types/state.js";
import { isInternalMcpDevelopmentRequest } from "../../shared/internal-mcp-development.js";
import { internalMcpRequestSchema } from "../../shared/internal-mcp.js";
import type { OperationRecord } from "../operation-registry.js";
import type { RuntimeInternalMcpCtx } from "../runtime-internal-mcp.js";
import type { DevelopmentStartOptions } from "../runtime-development-start.js";
import { createRuntimeSidebarNotes } from "../runtime-sidebar-notes.js";
import { createRuntimeDevelopmentMcp } from "./runtime-development-mcp.js";
import type { InternalMcpGrantContext } from "./internal-mcp-broker.js";

const operationId = "op-94b354f4-f56f-4710-a0af-48bbf99a6911";
const grant: InternalMcpGrantContext = {
  profileId: "p1",
  workspaceId: "starting-workspace",
  sessionId: "starting-workspace:panel-agent",
  panelId: "panel-agent",
  command: "codex",
  tasksEnabled: true,
  jiraEnabled: true,
  githubEnabled: true,
  gitlabEnabled: true,
  giteaEnabled: true,
};
const target = {
  provider: "github",
  connectionId: "gh",
  owner: "acme",
  repo: "app",
  baseBranch: "main",
  newBranchName: "fix/42",
} as const;
const source = { provider: "github", connectionId: "gh", repository: "acme/app", number: 42 } as const;
const branches = { baseBranch: "main", newBranchName: "fix/42" };

const workspace = (data: Partial<WorkspaceState>) => ({ panels: [], profileId: "p1", ...data }) as WorkspaceState;
const preparation = z.object({ preparationId: z.uuid() });

function harness() {
  let live = true;
  const state = {
    profiles: [{ id: "p1" }],
    settings: { integrations: { github: { enabled: true } } },
    workspaces: [
      workspace({ id: grant.workspaceId, sandboxEnabled: true, sandboxAllowedDomains: ["api.example"] }),
      workspace({ id: "development-workspace" }),
    ],
    sidebarNotes: [],
  } as unknown as AppState;
  const sessions = new Map([
    ["development-workspace:agent", { workspaceId: "development-workspace", status: "running" }],
  ]);
  const githubConnection = { id: "gh", profileId: "p1", enabled: true, repositoryFilters: ["acme/app"] };
  const gitlabConnection = { id: "gl", profileId: "p1", enabled: true, projectFilters: ["acme/app"] };
  const giteaConnection = { id: "gt", profileId: "p1", enabled: true, repositoryFilters: ["acme/app"] };
  const jiraConnection = { id: "jira", profileId: "p1", enabled: true };
  const record: OperationRecord = {
    operationId,
    profileId: "p1",
    originWorkspaceId: grant.workspaceId,
    kind: OPERATION_KIND_ISSUE_DEVELOPMENT,
    status: "succeeded",
    step: "agent",
    idempotencyKey: "start-42",
    inputHash: "input",
    artifacts: {},
    intent: { actor: "internal-mcp", provider: "github", connectionId: "gh", source },
    result: { workspaceId: "development-workspace", sessionId: "development-workspace:agent" },
    workspaceId: "development-workspace",
    createdAt: "2026-12-25T10:00:00Z",
    updatedAt: "2026-12-25T10:00:01Z",
  };
  const resolveGitHub = vi.fn(async () => ({
    owner: "acme",
    repo: "app",
    remoteUrl: "https://github.com/acme/app.git",
    issueRef: { connectionId: "gh", repository: "acme/app", number: 42, issueId: "9021", origin: "https://github.com" },
  }));
  const jiraIssue = vi.fn(async () => ({ ref: { connectionId: "jira", issueId: "42", issueKey: "APP-42" } }));
  const authorizeGitLabProject = vi.fn(async () => ({
    connection: gitlabConnection,
    token: "fake-token",
    project: { id: 3, path_with_namespace: "acme/app" },
  }));
  const getGitLabIssue = vi.fn(async () => ({ iid: 42, project_id: 3, updated_at: "2026-12-25T09:00:00Z" }));
  const getGiteaIssue = vi.fn(async () => ({ number: 42, pull_request: undefined as object | undefined }));
  const getGiteaRepo = vi.fn(async () => ({ full_name: "acme/app" }));

  const getState = () => state;
  const store = {
    mutate: vi.fn(async (_label: string, change: (draft: AppState) => void) => {
      change(state);
      return state;
    }),
  };
  const getWindowProfileId = (viewer?: string) => (viewer === "agent-profile:p1" ? "p1" : null);
  const { api: notes } = createRuntimeSidebarNotes({
    getWindowProfileId,
    getState,
    store,
    broadcastState: vi.fn(),
    shared: { sidebarNotesRevisions: new Map(), sidebarNotesRevisionBase: 0 } as never,
  });
  const startIssue = vi.fn(
    async (_input: StartIssueDevelopmentInput, _viewer: string, _options: DevelopmentStartOptions) => ({
      started: true,
      operationId,
      replayed: false,
    }),
  );
  const startJira = vi.fn(async () => {
    record.kind = "jira.start-development";
    record.intent = { ...record.intent, jiraIssueRef: { connectionId: "jira", issueId: "42", issueKey: "APP-42" } };
    return { started: true, operationId, replayed: false };
  });
  const api = createRuntimeDevelopmentMcp(
    {
      getState,
      selectInstalledAgentTemplate: async () => ({ template: { command: "codex" } }),
      sessions: { sessions },
      sessionSignals: new Map([["development-workspace:agent", { activity: "busy", turnActive: true }]]),
      providerHandlers: { agentResolveDevelopmentTarget: resolveGitHub },
      jiraManagerForMcp: { issue: jiraIssue },
      jiraConnections: () => [jiraConnection],
      getGitHubConnections: () => [githubConnection, { ...githubConnection, id: "private-profile", profileId: "p2" }],
      gitlab: {
        getPublishDeps: () => ({ api: { getProjectIssue: getGitLabIssue } }),
        resolveProjectIssueScope: authorizeGitLabProject,
        assertProjectIssueScopeUnchanged: vi.fn(),
      },
      gitea: {
        runAsAgent: (_assert: () => void, action: () => Promise<unknown>) => action(),
        session: () => ({ repository: () => ({ get: getGiteaRepo, issue: getGiteaIssue }), assertCurrent: vi.fn() }),
      },
      getGitLabConnections: () => [gitlabConnection],
      getGitLabSettings: () => ({ enabled: true }),
      getGiteaConnections: () => [giteaConnection],
      operations: {
        get: (id: string, profileId: string) => (id === operationId && profileId === "p1" ? record : null),
        list: () => [record],
      },
      late: { returnObj: { ...notes, startJiraDevelopment: startJira, startIssueDevelopment: startIssue } },
    } as unknown as RuntimeInternalMcpCtx,
    () => live,
  );

  function call(operation: string, input: unknown, as = grant) {
    const request = internalMcpRequestSchema.parse({ operation, input });
    if (!isInternalMcpDevelopmentRequest(request)) throw new Error("Expected issue development tool.");
    return api.execute(as, request, () => {});
  }

  return {
    call,
    state,
    store,
    notes,
    record,
    startIssue,
    startJira,
    resolveGitHub,
    jiraIssue,
    getGitLabIssue,
    authorizeGitLabProject,
    getGiteaIssue,
    revoke: () => {
      live = false;
    },
  };
}

describe("runtime MCP issue development adapters", () => {
  it("uses the provider's canonical issue identity and pins the development checkout to the caller's limits", async () => {
    const h = harness();
    const { preparationId } = preparation.parse(await h.call("development_prepare", { source, target, agent: null }));
    expect(h.resolveGitHub).toHaveBeenCalledWith(
      { connectionId: "gh", destinationRepository: "acme/app", issue: { repository: "acme/app", number: 42 } },
      "agent-profile:p1",
    );
    await h.call("development_start", { preparationId, confirm: true, idempotencyKey: "start-42" });
    const [input, viewer, options] = h.startIssue.mock.calls[0];
    expect(viewer).toBe("agent-profile:p1");
    expect(input.source).toEqual({ ...source, issueId: "9021", origin: "https://github.com" });
    expect(input.target).not.toHaveProperty("remoteUrl");
    expect(options).toMatchObject({
      originWorkspaceId: grant.workspaceId,
      suppressActivation: true,
      unattended: false,
    });
    const branch = workspace({
      cwd: "/development",
      internalMcpEnabled: true,
      jiraMcpEnabled: true,
      sshMcpEnabled: true,
      panels: [
        {
          id: "shell",
          title: "Shell",
          command: "npm test",
          cwd: "/different",
          sshMcpEnabled: true,
          startup: "default",
        },
      ],
    });
    options.limitWorkspace!(branch, false);
    expect(branch).toMatchObject({
      sandboxEnabled: true,
      sandboxAllowedDomains: ["api.example"],
      internalMcpEnabled: false,
      jiraMcpEnabled: false,
      sshMcpEnabled: false,
      panels: [{ cwd: "/development", startup: "manual", sandboxShell: true }],
    });
    expect(branch.panels[0]).not.toHaveProperty("sshMcpEnabled");
    expect(() => options.limitWorkspace!(workspace({}), true)).toThrow("already has a workspace");
    h.revoke();
    expect(() => options.assertGrant!()).toThrow("grant or provider connection changed");
  });

  it("denies profile widening and checks the actual Jira reference before starting", async () => {
    const h = harness();
    const forged = { ...target, connectionId: "private-profile" };
    await expect(
      h.call("development_prepare", {
        source: { ...source, connectionId: "private-profile" },
        target: forged,
        agent: null,
      }),
    ).rejects.toMatchObject({ code: "scope_denied" });
    expect(h.resolveGitHub).not.toHaveBeenCalled();

    const jiraIssueRef = { connectionId: "jira", issueId: "42", issueKey: "APP-42" };
    const input = { jiraIssueRef, target, agent: null, idempotencyKey: "jira-42", confirm: true };
    await h.call("jira_start_development", input);
    expect(h.jiraIssue).toHaveBeenCalledWith({ id: "jira", profileId: "p1", enabled: true }, "42", {
      forceRefresh: true,
    });
    expect(h.startJira).toHaveBeenCalledWith(
      { jiraIssueRef, target, agent: null, idempotencyKey: "jira-42" },
      "agent-profile:p1",
      expect.objectContaining({ suppressActivation: true }),
    );
    await expect(
      h.call("jira_start_development", {
        ...input,
        jiraIssueRef: { ...jiraIssueRef, issueKey: "WRONG-42" },
      }),
    ).rejects.toMatchObject({ code: "needs_reprepare" });
    expect(h.startJira).toHaveBeenCalledTimes(1);
  });

  it("reads GitLab issues within the scoped project and refuses a Gitea pull request in place of an issue", async () => {
    const h = harness();
    const gitlab = {
      source: { provider: "gitlab", connectionId: "gl", projectId: 3, iid: 42 },
      target: { provider: "gitlab", connectionId: "gl", projectId: "3", projectPath: "acme/app", ...branches },
      agent: null,
    };
    expect(await h.call("development_prepare", gitlab)).toMatchObject({
      source: { ...gitlab.source, expectedUpdatedAt: "2026-12-25T09:00:00Z" },
    });
    expect(h.authorizeGitLabProject).toHaveBeenCalledWith("gl", 3, "p1");
    expect(h.getGitLabIssue).toHaveBeenCalledWith(expect.objectContaining({ id: "gl" }), "fake-token", 3, 42);
    const gitea = {
      source: { provider: "gitea", connectionId: "gt", repository: "acme/app", number: 42 },
      target: { provider: "gitea", connectionId: "gt", repository: "acme/app", ...branches },
      agent: null,
    };
    expect(await h.call("development_prepare", gitea)).toMatchObject({ source: gitea.source });
    h.getGiteaIssue.mockResolvedValueOnce({ number: 42, pull_request: {} });
    await expect(h.call("development_prepare", gitea)).rejects.toMatchObject({ code: "invalid_request" });
  });

  it.each([false, true])(
    "passes the caller's automation mode to a single agent (automation=%s)",
    async (automation) => {
      const h = harness();
      if (automation) h.state.workspaces[0].automation = {} as WorkspaceState["automation"];
      const { preparationId } = preparation.parse(
        await h.call("development_prepare", { source, target, agent: "codex", mode: "implement" }),
      );
      await h.call("development_start", { preparationId, confirm: true, idempotencyKey: "launch-agent" });
      expect(h.startIssue.mock.calls[0][2]).toMatchObject({ unattended: automation, suppressActivation: true });
    },
  );

  it("refuses a judged launch from an unattended automation", async () => {
    const h = harness();
    h.state.workspaces[0].automation = {} as WorkspaceState["automation"];
    await expect(
      h.call("development_prepare", {
        source,
        target,
        agent: "codex",
        mode: "implement",
        judge: "claude",
      }),
    ).rejects.toMatchObject({ code: "start_refused" });
    expect(h.resolveGitHub).not.toHaveBeenCalled();
  });

  it("saves the continuation only in the recorded development workspace and reuses an edited note on retry", async () => {
    const h = harness();
    const input = { operationId, instructions: "Review the changed acceptance criteria." };
    const result = await h.call("development_continue", input);
    expect(result).toMatchObject({ status: "operator_review", workspaceId: "development-workspace" });
    const scope = { profileId: "p1", workspaceId: "development-workspace" };
    const [note] = h.notes.listSidebarNotes(scope, "agent-profile:p1").workspace;
    expect(note.text).toContain(input.instructions);
    await h.notes.saveSidebarNote(
      { ...scope, id: note.id, expectedRevision: note.revision, text: "Operator edits." },
      "agent-profile:p1",
    );
    expect(await h.call("development_continue", input)).toEqual(result);
    expect(h.notes.listSidebarNotes(scope, "agent-profile:p1").workspace).toMatchObject([
      { id: note.id, text: "Operator edits." },
    ]);
    await expect(h.call("development_continue", input, { ...grant, workspaceId: "unrelated" })).rejects.toMatchObject({
      code: "operation_not_found",
    });
    expect(h.store.mutate).toHaveBeenCalledTimes(2);
  });
});
