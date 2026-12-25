import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { internalMcpRequestSchema } from "../../shared/internal-mcp.js";
import { isInternalMcpDevelopmentRequest } from "../../shared/internal-mcp-development.js";
import { OPERATION_KIND_ISSUE_DEVELOPMENT } from "../../shared/issue-development.js";
import { OPERATION_KIND_JIRA_DEVELOPMENT } from "../../shared/jira-development.js";
import type { OperationRecord } from "../operation-registry.js";
import {
  createDevelopmentMcpApi,
  developmentProviderGranted,
  type DevelopmentMcpOptions,
} from "./development-mcp-api.js";
import type { InternalMcpGrantContext } from "./internal-mcp-broker.js";

const grant: InternalMcpGrantContext = {
  profileId: "profile",
  workspaceId: "origin",
  sessionId: "caller-tab",
  panelId: "caller-panel",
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
const proposed = { target, source, agent: "codex", mode: "implement", effort: "medium", judge: "claude" } as const;
const jiraIssueRef = { connectionId: "jira", issueId: "1000", issueKey: "APP-42" };
const jira = { target, jiraIssueRef, agent: null, idempotencyKey: "jira-start-42", confirm: true };

function harness() {
  let time = Date.UTC(2026, 11, 25);
  let scopeVersion = "initial";
  const records = new Map<string, OperationRecord>();
  const resolve = vi.fn<DevelopmentMcpOptions["resolve"]>(async (_grant, { source, ...input }, assertGrant) => {
    assertGrant();
    if (source.provider === "jira") {
      const { connectionId, issueId, issueKey } = source;
      return { kind: "jira", input: { ...input, jiraIssueRef: { connectionId, issueId, issueKey } }, scopeVersion };
    }
    const resolved = source.provider === "github" ? { ...source, issueId: "42", origin: "https://github.com" } : source;
    return { kind: "issue", input: { ...input, source: resolved }, scopeVersion };
  });
  const start = vi.fn<DevelopmentMcpOptions["start"]>(async (grant, plan, assertGrant) => {
    assertGrant();
    const previous = [...records.values()].find(
      (record) =>
        record.profileId === grant.profileId &&
        record.originWorkspaceId === grant.workspaceId &&
        record.idempotencyKey === plan.input.idempotencyKey,
    );
    if (previous) return { started: true, operationId: previous.operationId, replayed: true };
    const operationId = `op-${randomUUID()}`;
    records.set(operationId, {
      operationId,
      profileId: grant.profileId,
      originWorkspaceId: grant.workspaceId,
      kind: plan.kind === "jira" ? OPERATION_KIND_JIRA_DEVELOPMENT : OPERATION_KIND_ISSUE_DEVELOPMENT,
      idempotencyKey: plan.input.idempotencyKey,
      inputHash: "input",
      status: "accepted",
      step: "checkout",
      intent: {
        actor: "internal-mcp",
        agent: plan.input.agent,
        branch: plan.input.target.newBranchName,
        provider: plan.input.target.provider,
        ...(plan.kind === "jira" ? { jiraIssueRef: plan.input.jiraIssueRef } : { source: plan.input.source }),
      },
      artifacts: {},
      createdAt: new Date(time).toISOString(),
      updatedAt: new Date(time).toISOString(),
    });
    return { started: true, operationId, replayed: false };
  });
  const agentStatus = vi.fn<DevelopmentMcpOptions["agentStatus"]>(() => ({
    sessionStatus: "running",
    turnActivity: "working",
    turnActive: true,
  }));
  const api = createDevelopmentMcpApi({
    operations: {
      get: (id, profileId) => {
        const record = records.get(id);
        return record?.profileId === profileId ? record : null;
      },
      list: (profileId) => [...records.values()].filter((record) => record.profileId === profileId),
    },
    canView: (grant, record) => record.intent.provider === "github" && developmentProviderGranted(grant, "github"),
    resolve,
    start,
    agentStatus,
    saveContinuation: async (_grant, _op, _workspace, _instructions, assertCurrent) => {
      assertCurrent();
      return { noteId: "follow-up" };
    },
    now: () => time,
  });
  const call = (operation: string, input: unknown, as = grant) => {
    const parsed = internalMcpRequestSchema.parse({ operation, input });
    if (!isInternalMcpDevelopmentRequest(parsed)) throw new Error("Expected a development request.");
    return api.execute(as, parsed, () => {});
  };
  return {
    records,
    start,
    resolve,
    agentStatus,
    call,
    changeScope: () => {
      scopeVersion = "changed";
    },
    advance: () => {
      time += 16 * 60_000;
    },
  };
}

describe("MCP issue development", () => {
  it("prepares a real issue, requires confirmation, and returns the same run on retry", async () => {
    const h = harness();
    const prepared = (await h.call("development_prepare", proposed)) as { preparationId: string };
    expect(prepared).toMatchObject({
      source: { provider: "github", repository: "acme/app", issueId: "42" },
      destination: { provider: "github", repository: "acme/app", baseBranch: "main", branch: "fix/42" },
      agent: "codex",
      judge: "claude",
      confirmDifferentRepositoryRequired: false,
    });
    expect(h.start).not.toHaveBeenCalled();
    const input = { preparationId: prepared.preparationId, idempotencyKey: "start-42" };
    expect(() => h.call("development_start", input)).toThrow();
    const accepted = await h.call("development_start", { ...input, confirm: true });
    expect(accepted).toMatchObject({ startStatus: "accepted", replayed: false });
    expect(await h.call("development_start", { ...input, confirm: true })).toEqual({
      ...(accepted as object),
      replayed: true,
    });
    await expect(
      h.call("development_start", {
        ...input,
        confirm: true,
        idempotencyKey: "different-key",
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect(h.records.size).toBe(1);
  });

  it("rechecks a same-tab preparation, rejects changed scope, and expires it", async () => {
    const h = harness();
    const { preparationId } = (await h.call("development_prepare", proposed)) as { preparationId: string };
    const input = { preparationId, confirm: true, idempotencyKey: "start-42" };
    await expect(h.call("development_start", input, { ...grant, sessionId: "other-tab" })).rejects.toMatchObject({
      code: "preparation_not_found",
    });
    h.changeScope();
    await expect(h.call("development_start", input)).rejects.toMatchObject({ code: "needs_reprepare" });
    h.advance();
    await expect(h.call("development_start", input)).rejects.toMatchObject({ code: "preparation_not_found" });
    expect(h.start).not.toHaveBeenCalled();
  });

  it("requires a destination grant and refuses cross-provider and cross-connection plans", async () => {
    const h = harness();
    await expect(h.call("jira_start_development", jira, { ...grant, tasksEnabled: false })).rejects.toMatchObject({
      code: "scope_denied",
    });
    await expect(h.call("jira_start_development", jira, { ...grant, githubEnabled: false })).rejects.toMatchObject({
      code: "scope_denied",
    });
    await expect(h.call("jira_start_development", jira, { ...grant, jiraEnabled: false })).rejects.toMatchObject({
      code: "scope_denied",
    });
    await expect(
      h.call("development_prepare", {
        ...proposed,
        target: { ...target, connectionId: "other" },
      }),
    ).rejects.toMatchObject({ code: "scope_denied" });
    await expect(
      h.call("development_prepare", {
        ...proposed,
        source: { provider: "gitlab", connectionId: "gl", projectId: 7, iid: 42 },
      }),
    ).rejects.toMatchObject({ code: "scope_denied" });
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
  });

  it("requires additional confirmation of a different GitHub repository", async () => {
    const h = harness();
    const plan = (await h.call("development_prepare", {
      ...proposed,
      target: { ...target, repo: "destination" },
    })) as { preparationId: string };
    expect(plan).toMatchObject({ confirmDifferentRepositoryRequired: true });
    const input = { preparationId: plan.preparationId, idempotencyKey: "start-42", confirm: true };
    await expect(h.call("development_start", input)).rejects.toMatchObject({ code: "start_refused" });
    expect(h.start).not.toHaveBeenCalled();
    await h.call("development_start", { ...input, confirmDifferentRepository: true });
    expect(h.start.mock.calls[0][1].input).toMatchObject({ confirmDifferentRepository: true });
  });

  it("lists only this workspace's runs and reports session activity separately from start", async () => {
    const h = harness();
    const { operationId } = (await h.call("jira_start_development", jira)) as { operationId: string };
    const otherOrigin = { ...grant, workspaceId: "different-origin" };
    await h.call("jira_start_development", jira, otherOrigin);
    await h.call("jira_start_development", jira, { ...grant, profileId: "different-profile" });
    const op = h.records.get(operationId)!;
    h.records.set(randomUUID(), { ...op, intent: { ...op.intent, actor: "operator" } });
    h.records.set(randomUUID(), { ...op, kind: "unknown" });
    expect(await h.call("development_list", {})).toMatchObject({ runs: [{ operationId }] });
    await expect(h.call("development_get", { operationId }, otherOrigin)).rejects.toMatchObject({
      code: "operation_not_found",
    });
    await expect(h.call("development_get", { operationId }, { ...grant, githubEnabled: false })).rejects.toMatchObject({
      code: "operation_not_found",
    });
    await expect(
      h.call("development_continue", { operationId, instructions: "Review the spec." }),
    ).rejects.toMatchObject({
      code: "preparation_not_ready",
    });
    op.status = "succeeded";
    op.workspaceId = "development-workspace";
    op.result = { agentName: "codex", sessionId: "worker", filesDir: ".strideterm/jira/APP-42", path: "/private/path" };
    expect(await h.call("development_get", { operationId })).toMatchObject({
      startStatus: "succeeded",
      agent: "codex",
      agentStatus: { sessionStatus: "running", turnActivity: "working", turnActive: true },
      filesDir: ".strideterm/jira/APP-42",
    });
    expect(h.agentStatus).toHaveBeenCalledWith(grant, "development-workspace", "worker");
    expect(await h.call("development_continue", { operationId, instructions: "Review the spec." })).toMatchObject({
      status: "operator_review",
      noteId: "follow-up",
      workspaceId: "development-workspace",
      draft: "Review the spec.",
    });
    expect(() =>
      h.call("development_continue", {
        operationId,
        instructions: "Use this other terminal.",
        sessionId: "arbitrary",
      }),
    ).toThrow();
  });

  it("rejects raw clone URLs, unsafe branches, and client-supplied scope", () => {
    const invalid = [
      { ...proposed, target: { ...target, remoteUrl: "file:///tmp/checkout" } },
      { ...proposed, target: { ...target, newBranchName: "-dangerous" } },
      { ...proposed, target: { ...target, newBranchName: "fix/../something" } },
      { ...proposed, target: { ...target, baseBranch: "main^" } },
      { ...proposed, profileId: "another-profile" },
    ];
    for (const input of invalid)
      expect(internalMcpRequestSchema.safeParse({ operation: "development_prepare", input }).success).toBe(false);
  });
});
