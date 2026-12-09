import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ReviewPrActionSnapshot } from "../../shared/review-pr-actions.js";
import type { WorkspaceState } from "../../shared/types/state.js";
import { createOperationRegistry } from "../operation-registry.js";
import { createReviewPrActionService, recoverReviewPrActionResult } from "./pr-actions.js";

const profileId = "profile-a";
const prKey = "conn:owner/repo:42";
const rootPaths: string[] = [];
const noopLog = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

afterEach(async () => {
  await Promise.all(rootPaths.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function snapshot(sha = "head-a"): ReviewPrActionSnapshot {
  return {
    provider: "github",
    prKey,
    connectionId: "conn",
    repository: "owner/repo",
    number: 42,
    title: "Example PR",
    state: "open",
    isDraft: false,
    autoMerge: false,
    source: { repository: "fork/repo", branch: "feature", sha },
    target: { repository: "owner/repo", branch: "main", sha: "base-a" },
    checks: { state: "success", total: 1, successful: 1, failed: 0, pending: 0, items: [] },
    mergeReadiness: { state: "ready" },
    review: { approvals: 1, changesRequested: 0, requiredApprovals: 1 },
    supportedActions: ["merge", "approve"],
  };
}

async function harness(
  options: {
    now?: () => number;
    audit?: { insertEntry: () => number | null; finishEntry: () => boolean };
    refreshGitHub?: () => Promise<void>;
  } = {},
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "strideterm-pr-action-unit-"));
  rootPaths.push(dir);
  const operations = createOperationRegistry({
    dir: path.join(dir, "operations"),
    log: noopLog,
    emitFinished() {},
    onChange() {},
  });
  const workspaces = ["workspace-a", "workspace-b"].map((id) => ({
    id,
    name: id,
    profileId,
    cwd: `C:/fake/${id}`,
    panels: [],
    review: {
      provider: "github",
      prKey,
      connectionId: "conn",
      sourceRepository: { fullName: "fork/repo" },
      pullRequest: { sourceRefName: "refs/heads/feature" },
    },
  })) as unknown as WorkspaceState[];
  const manager = {
    getConnectionScopeRevision: vi.fn(() => 0),
    validatePullRequestReviewer: vi.fn(async () => ({ login: "Verified-Reviewer", id: 123 })),
    getPullRequestActionSnapshot: vi.fn(async () => snapshot()),
    executePullRequestAction: vi.fn(async () => ({
      provider: "github",
      prKey,
      action: "merge",
      status: "completed",
      message: "Merged.",
    })),
  };
  const service = createReviewPrActionService({
    getState: () => ({ workspaces, profiles: [{ id: profileId }] }),
    locate(workspaceId, requestedProfile) {
      const workspace = workspaces.find((item) => item.id === workspaceId);
      if (!workspace || requestedProfile !== profileId) throw new Error("Workspace unavailable.");
      return { workspace, provider: "github", manager, profileId };
    },
    operations,
    auditStores: { github: options.audit || { insertEntry: () => 1, finishEntry: () => true } },
    refreshAzure: async () => {},
    refreshGitHub: options.refreshGitHub ?? (async () => {}),
    broadcastState() {},
    log: noopLog,
    now: options.now,
  });
  return { dir, operations, workspaces, manager, service };
}

async function proposal(h: Awaited<ReturnType<typeof harness>>, workspaceId = "workspace-a") {
  const accepted = await h.service.startProposal(
    { action: "merge", options: {}, idempotencyKey: `proposal-${workspaceId}-key` },
    { profileId, workspaceId, requester: { source: "mcp", agent: "test", panelId: "panel" } },
  );
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const op = h.operations.get(accepted.operationId, profileId);
    if (op?.status === "succeeded") return op.result!.proposal as { proposalId: string };
    if (op?.status === "failed") throw new Error(op.error?.message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Proposal did not finish.");
}

async function finish(h: Awaited<ReturnType<typeof harness>>, operationId: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const op = h.operations.get(operationId, profileId);
    if (op?.status === "succeeded" || op?.status === "failed") return op;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Action did not finish.");
}

describe("review PR action service safety", () => {
  test("expires an existing proposal after the GitHub connection changes without deduplicating the new proposal", async () => {
    const h = await harness();
    const previous = await proposal(h);
    h.manager.getConnectionScopeRevision.mockReturnValue(1);

    await h.service.prepareUserProposal("merge", {}, "workspace-a", profileId, () => {});
    const next = h.service.stateFor().pending.find((item) => item.proposalId !== previous.proposalId);
    expect(next).toBeDefined();
    const expired = await h.service.confirm({ proposalId: previous.proposalId, approved: true }, profileId, "window-1");
    expect(expired).toEqual({ status: "expired" });
    expect(h.manager.executePullRequestAction).not.toHaveBeenCalled();

    const confirmed = await h.service.confirm({ proposalId: next!.proposalId, approved: true }, profileId, "window-1");
    expect((await finish(h, confirmed.operationId!)).status).toBe("succeeded");
    expect(h.manager.executePullRequestAction).toHaveBeenCalledTimes(1);
  });

  test("rejects a proposal when the workspace REST ID differs despite a matching node ID", async () => {
    const h = await harness();
    const pullRequest = h.workspaces[0].review!.pullRequest!;
    pullRequest.nodeId = "shared-node";
    pullRequest.restId = 700;
    h.manager.getPullRequestActionSnapshot.mockResolvedValue({
      ...snapshot(),
      githubNodeId: "shared-node",
      githubRestId: 701,
    });

    await expect(proposal(h)).rejects.toThrow("does not match this review workspace");
    expect(h.manager.executePullRequestAction).not.toHaveBeenCalled();
  });

  test("explains the GitHub merge queue handoff when a merge proposal is unavailable", async () => {
    const h = await harness();
    const reason = "Open the pull request on GitHub to add it to the merge queue.";
    h.manager.getPullRequestActionSnapshot.mockResolvedValue({
      ...snapshot(),
      mergeReadiness: { state: "blocked", reason },
      supportedActions: ["approve"],
    });

    await expect(proposal(h)).rejects.toThrow(reason);
    expect(h.manager.executePullRequestAction).not.toHaveBeenCalled();
  });

  test("expires a pending proposal when the review workspace moves to another checkout", async () => {
    const h = await harness();
    const previous = await proposal(h);
    h.workspaces[0].cwd = "C:/fake/replacement-checkout";

    await expect(
      h.service.confirm({ proposalId: previous.proposalId, approved: true }, profileId, "window-1"),
    ).resolves.toEqual({ status: "expired" });
    expect(h.manager.executePullRequestAction).not.toHaveBeenCalled();
  });

  test("requires confirmation for an enqueue proposal and preserves its queued outcome", async () => {
    const h = await harness();
    h.manager.getPullRequestActionSnapshot.mockResolvedValue({
      ...snapshot(),
      mergeReadiness: { state: "blocked", reason: "The target branch uses the GitHub merge queue." },
      supportedActions: ["enqueue_merge"],
    });
    h.manager.executePullRequestAction.mockResolvedValue({
      provider: "github",
      prKey,
      action: "enqueue_merge",
      status: "queued",
      message: "GitHub added the pull request to the merge queue.",
    });
    const started = await h.service.startProposal(
      { action: "enqueue_merge", options: {}, idempotencyKey: "queue-confirmation" },
      { profileId, workspaceId: "workspace-a", requester: { source: "mcp", agent: "test", panelId: "panel" } },
    );
    const proposed = await finish(h, started.operationId);
    expect(proposed.status).toBe("succeeded");
    const proposal = proposed.result?.proposal as { proposalId: string };
    expect(h.manager.executePullRequestAction).not.toHaveBeenCalled();

    const decision = await h.service.confirm(
      { proposalId: proposal.proposalId, approved: true },
      profileId,
      "window-1",
    );
    const finished = await finish(h, decision.operationId!);
    expect(finished.result).toMatchObject({ action: "enqueue_merge", status: "queued" });
    expect(h.manager.executePullRequestAction).toHaveBeenCalledTimes(1);
  });

  test("pins the preferred configured merge method and rejects a disabled choice", async () => {
    const h = await harness();
    h.manager.getPullRequestActionSnapshot.mockResolvedValue({
      ...snapshot(),
      mergeMethods: { allowed: ["squash", "rebase"], viewerDefault: "rebase" },
    });
    const caller = {
      profileId,
      workspaceId: "workspace-a",
      requester: { source: "mcp", agent: "test", panelId: "panel" } as const,
    };
    const disallowed = await h.service.startProposal(
      { action: "merge", options: { mergeMethod: "merge" }, idempotencyKey: "merge-disabled" },
      caller,
    );
    expect((await finish(h, disallowed.operationId)).error?.message).toContain("merge method is unavailable");
    const proposed = await proposal(h);
    const pending = h.service.stateFor().pending.find((item) => item.proposalId === proposed.proposalId);
    expect(pending?.options).toEqual({ mergeMethod: "rebase" });
    expect(pending?.snapshot.mergeMethods).toBeUndefined();
    expect(h.manager.executePullRequestAction).not.toHaveBeenCalled();
  });

  test("includes the server-verified reviewer account in the confirmation", async () => {
    const h = await harness();
    const inspected = { ...snapshot(), supportedActions: ["request_review"] as const };
    h.manager.getPullRequestActionSnapshot.mockResolvedValue({
      ...inspected,
      supportedActions: [...inspected.supportedActions],
    });
    await h.service.prepareUserProposal(
      "request_review",
      { reviewerLogin: "verified-reviewer" },
      "workspace-a",
      profileId,
      () => {},
    );
    const pending = h.service.stateFor().pending[0];
    expect(pending.options).toEqual({ reviewerLogin: "Verified-Reviewer", reviewerId: 123 });
    expect(pending.message).toContain("@Verified-Reviewer");
    expect(h.manager.executePullRequestAction).not.toHaveBeenCalled();
  });

  test("audit intent failure blocks remote mutation", async () => {
    const h = await harness({ audit: { insertEntry: () => null, finishEntry: () => true } });
    const p = await proposal(h);
    const decision = await h.service.confirm({ proposalId: p.proposalId, approved: true }, profileId, "window-1");
    const result = await finish(h, decision.operationId!);
    expect(result.status).toBe("failed");
    expect(result.error?.message).toContain("audit");
    expect(h.manager.executePullRequestAction).not.toHaveBeenCalled();
  });

  test("Azure DevOps audit entries use the workspace organization URL and project name", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "strideterm-pr-action-ado-audit-"));
    rootPaths.push(dir);
    const operations = createOperationRegistry({
      dir: path.join(dir, "operations"),
      log: noopLog,
      emitFinished() {},
      onChange() {},
    });
    const adoKey = "ado-connection:Project/repo:42";
    const workspace = {
      id: "ado-workspace",
      name: "Azure PR",
      cwd: "C:/fake/ado",
      profileId,
      panels: [],
      review: {
        provider: "azure-devops",
        prKey: adoKey,
        connectionId: "ado-connection",
        orgUrl: "https://dev.azure.com/acme-org",
        project: { name: "Project" },
        sourceRepository: { fullName: "Project/repo" },
        pullRequest: { sourceRefName: "refs/heads/feature" },
      },
    } as unknown as WorkspaceState;
    const adoSnapshot: ReviewPrActionSnapshot = {
      ...snapshot(),
      provider: "azure-devops",
      prKey: adoKey,
      connectionId: "ado-connection",
      repository: "Project/repo",
      state: "active",
      source: { repository: "Project/repo", branch: "feature", sha: "head" },
      target: { repository: "Project/repo", branch: "main", sha: "base" },
      mergeReadiness: { state: "ready" },
      supportedActions: ["approve"],
    };
    const auditEntry = vi.fn(() => 7);
    const manager = {
      getPullRequestActionSnapshot: vi.fn(async () => adoSnapshot),
      executePullRequestAction: vi.fn(async () => ({
        provider: "azure-devops",
        prKey: adoKey,
        action: "approve",
        status: "completed",
        message: "Approval recorded.",
      })),
    };
    const service = createReviewPrActionService({
      getState: () => ({ workspaces: [workspace], profiles: [{ id: profileId }] }),
      locate: () => ({ workspace, provider: "azure-devops", manager, profileId }),
      operations,
      auditStores: { azure: { insertEntry: auditEntry, finishEntry: () => true } },
      refreshAzure: async () => {},
      refreshGitHub: async () => {},
      broadcastState() {},
      log: noopLog,
    });
    const proposalOp = await service.startProposal(
      { action: "approve", options: {}, idempotencyKey: "ado-audit-key" },
      { profileId, workspaceId: workspace.id, requester: { source: "mcp", agent: "test", panelId: "panel" } },
    );
    let proposalRecord;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      proposalRecord = operations.get(proposalOp.operationId, profileId);
      if (proposalRecord?.status === "succeeded") break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(proposalRecord?.status, proposalRecord?.error?.message).toBe("succeeded");
    const proposalId = String(proposalRecord?.result?.proposalId || "");
    expect(proposalId).not.toBe("");
    const confirmation = await service.confirm({ proposalId, approved: true }, profileId, "window-ado");
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const operation = operations.get(confirmation.operationId!, profileId);
      if (operation?.status === "succeeded" || operation?.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(auditEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        organization: "https://dev.azure.com/acme-org",
        project: "Project",
      }),
    );
  });

  test("source commit drift after confirmation returns stale and performs no mutation", async () => {
    const h = await harness();
    const p = await proposal(h);
    h.manager.getPullRequestActionSnapshot.mockResolvedValue(snapshot("head-b"));
    const decision = await h.service.confirm({ proposalId: p.proposalId, approved: true }, profileId, "window-1");
    const result = await finish(h, decision.operationId!);
    expect(result.result).toMatchObject({ status: "stale" });
    expect(h.manager.executePullRequestAction).not.toHaveBeenCalled();
  });

  test.each(["replacement-node", undefined])(
    "marks a saved GitHub proposal stale when the provider node ID becomes %s",
    async (githubNodeId) => {
      const h = await harness();
      h.manager.getPullRequestActionSnapshot.mockResolvedValue({ ...snapshot(), githubNodeId: "original-node" });
      const p = await proposal(h);
      const saved = h.service.stateFor().pending.find((item) => item.proposalId === p.proposalId);
      expect(saved?.snapshot.githubNodeId).toBe("original-node");
      h.manager.getPullRequestActionSnapshot.mockResolvedValue({ ...snapshot(), githubNodeId });
      const decision = await h.service.confirm({ proposalId: p.proposalId, approved: true }, profileId, "window-1");
      const result = await finish(h, decision.operationId!);
      expect(result.result).toMatchObject({ status: "stale" });
      expect(h.manager.executePullRequestAction).not.toHaveBeenCalled();
    },
  );

  test("provider-side recheck drift is stale rather than an uncertain mutation failure", async () => {
    const h = await harness();
    const p = await proposal(h);
    h.manager.executePullRequestAction.mockRejectedValue(
      new Error("Pull request changed since the action was proposed. Refresh and propose it again."),
    );
    const decision = await h.service.confirm({ proposalId: p.proposalId, approved: true }, profileId, "window-1");
    const result = await finish(h, decision.operationId!);
    expect(result.status).toBe("succeeded");
    expect(result.result).toMatchObject({ status: "stale" });
  });

  test("check item order does not invalidate an otherwise identical proposal", async () => {
    const h = await harness();
    const first = snapshot();
    first.checks = {
      state: "success",
      total: 3,
      successful: 3,
      failed: 0,
      pending: 0,
      items: [
        { name: "build", state: "success", kind: "check" },
        { name: "test", state: "success", kind: "check", details: "Linux" },
        { name: "test", state: "success", kind: "check", details: "Windows" },
      ],
    };
    h.manager.getPullRequestActionSnapshot.mockResolvedValue(first);
    const p = await proposal(h);
    h.manager.getPullRequestActionSnapshot.mockResolvedValue({
      ...first,
      checks: { ...first.checks, items: [...first.checks.items].reverse() },
    });
    const decision = await h.service.confirm({ proposalId: p.proposalId, approved: true }, profileId, "window-1");
    const result = await finish(h, decision.operationId!);
    expect(result.status).toBe("succeeded");
    expect(result.result).toMatchObject({ status: "completed" });
    expect(h.manager.executePullRequestAction).toHaveBeenCalledTimes(1);
  });

  test.each(["PR relink", "checkout change", "connection revision"] as const)(
    "%s while fresh state is loading prevents the provider action",
    async (change) => {
      const h = await harness();
      const p = await proposal(h);
      let release!: () => void;
      let started!: () => void;
      const entered = new Promise<void>((resolve) => (started = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      h.manager.getPullRequestActionSnapshot.mockImplementation(async () => {
        started();
        await gate;
        return snapshot();
      });
      const decision = await h.service.confirm({ proposalId: p.proposalId, approved: true }, profileId, "window-1");
      await entered;
      if (change === "PR relink") h.workspaces[0].review!.prKey = "conn:owner/repo:99";
      if (change === "checkout change") h.workspaces[0].cwd = "C:/fake/replacement-checkout";
      if (change === "connection revision") h.manager.getConnectionScopeRevision.mockReturnValue(1);
      release();
      const result = await finish(h, decision.operationId!);
      expect(result.result).toMatchObject({ status: "stale" });
      expect(h.manager.executePullRequestAction).not.toHaveBeenCalled();
    },
  );

  test("preserves the provider read error when the review identity stays current", async () => {
    const h = await harness();
    const p = await proposal(h);
    h.manager.getPullRequestActionSnapshot.mockRejectedValueOnce(new Error("GitHub read timed out"));

    const decision = await h.service.confirm({ proposalId: p.proposalId, approved: true }, profileId, "window-1");
    const result = await finish(h, decision.operationId!);
    expect(result.status).toBe("failed");
    expect(result.error?.message).toContain("GitHub read timed out");
    expect(h.manager.executePullRequestAction).not.toHaveBeenCalled();
  });

  test("expired and rejected proposals remain terminal", async () => {
    let now = 1_700_000_000_000;
    const h = await harness({ now: () => now });
    const expired = await proposal(h);
    now += 11 * 60 * 1000;
    expect(await h.service.confirm({ proposalId: expired.proposalId, approved: true }, profileId, "window-1")).toEqual({
      status: "expired",
    });

    now = 1_700_000_000_000;
    const rejected = await proposal(h, "workspace-b");
    expect(
      await h.service.confirm({ proposalId: rejected.proposalId, approved: false }, profileId, "window-1"),
    ).toEqual({ status: "rejected" });
    expect(await h.service.confirm({ proposalId: rejected.proposalId, approved: true }, profileId, "window-1")).toEqual(
      { status: "rejected" },
    );
    expect(h.manager.executePullRequestAction).not.toHaveBeenCalled();
  });

  test("same provider PR is serialized across workspaces", async () => {
    const h = await harness();
    const first = await proposal(h, "workspace-a");
    const second = await proposal(h, "workspace-b");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    h.manager.executePullRequestAction.mockImplementation(async () => {
      await gate;
      return { provider: "github", prKey, action: "merge", status: "completed", message: "Merged." };
    });
    const a = await h.service.confirm({ proposalId: first.proposalId, approved: true }, profileId, "window-1");
    const b = await h.service.confirm({ proposalId: second.proposalId, approved: true }, profileId, "window-2");
    for (let attempt = 0; attempt < 100 && h.manager.executePullRequestAction.mock.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(h.manager.executePullRequestAction).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([finish(h, a.operationId!), finish(h, b.operationId!)]);
    expect(h.manager.executePullRequestAction).toHaveBeenCalledTimes(2);
  });

  test("a queued proposal is stale after an earlier action changes the PR", async () => {
    const h = await harness();
    const first = await proposal(h, "workspace-a");
    const second = await proposal(h, "workspace-b");
    let changed = false;
    h.manager.getPullRequestActionSnapshot.mockImplementation(async () => snapshot(changed ? "head-b" : "head-a"));
    h.manager.executePullRequestAction.mockImplementation(async () => {
      changed = true;
      return { provider: "github", prKey, action: "merge", status: "completed", message: "Merged." };
    });
    const a = await h.service.confirm({ proposalId: first.proposalId, approved: true }, profileId, "window-1");
    const b = await h.service.confirm({ proposalId: second.proposalId, approved: true }, profileId, "window-2");
    await Promise.all([finish(h, a.operationId!), finish(h, b.operationId!)]);
    const secondResult = h.operations.get(b.operationId!, profileId)?.result;
    expect(secondResult).toMatchObject({ status: "stale" });
    expect(h.manager.executePullRequestAction).toHaveBeenCalledTimes(1);
  });

  test.each(["repository casing", "different accounts", "different hosts", "one missing node ID"] as const)(
    "scopes the GitHub pull request action lock for %s",
    async (variant) => {
      const h = await harness();
      const separateHosts = variant === "different hosts";
      const acrossAccounts = variant !== "repository casing";
      const secondConnection = acrossAccounts ? "conn-2" : "conn";
      const secondKey = `${secondConnection}:OWNER/REPO:42`;
      h.workspaces[1].review!.prKey = secondKey;
      h.workspaces[1].review!.connectionId = secondConnection;
      let changed = false;
      h.manager.getPullRequestActionSnapshot.mockImplementation(async (key?: string) => ({
        ...snapshot(changed ? "head-b" : "head-a"),
        ...(acrossAccounts && {
          ...(variant !== "one missing node ID" || key !== secondKey ? { githubNodeId: "pr-node-42" } : {}),
          url: `https://${separateHosts && key === secondKey ? "ghe.example" : "github.com"}/owner/repo/pull/42`,
        }),
        ...(key === secondKey && { prKey: secondKey, connectionId: secondConnection, repository: "OWNER/REPO" }),
      }));
      const first = await proposal(h, "workspace-a");
      const second = await proposal(h, "workspace-b");
      let signalWrite!: () => void;
      let finishWrite!: () => void;
      const entered = new Promise<void>((resolve) => (signalWrite = resolve));
      const gate = new Promise<void>((resolve) => (finishWrite = resolve));
      h.manager.executePullRequestAction.mockImplementationOnce(async () => {
        signalWrite();
        await gate;
        changed = true;
        return { provider: "github", prKey, action: "merge", status: "completed", message: "Merged." };
      });
      h.manager.executePullRequestAction.mockResolvedValueOnce({
        provider: "github",
        prKey: secondKey,
        action: "merge",
        status: "completed",
        message: "Merged.",
      });

      const a = await h.service.confirm({ proposalId: first.proposalId, approved: true }, profileId, "window-1");
      await entered;
      try {
        const b = await h.service.confirm({ proposalId: second.proposalId, approved: true }, profileId, "window-2");
        if (separateHosts) {
          expect((await finish(h, b.operationId!)).result).toMatchObject({ status: "completed" });
          expect(h.manager.executePullRequestAction).toHaveBeenCalledTimes(2);
          finishWrite();
          expect((await finish(h, a.operationId!)).result).toMatchObject({ status: "completed" });
          return;
        }
        expect(h.manager.getPullRequestActionSnapshot).toHaveBeenCalledTimes(3);
        finishWrite();
        expect((await finish(h, a.operationId!)).result).toMatchObject({ status: "completed" });
        expect((await finish(h, b.operationId!)).result).toMatchObject({ status: "stale" });
        expect(h.manager.executePullRequestAction).toHaveBeenCalledOnce();
      } finally {
        finishWrite();
      }
    },
  );

  test("audit outcome or refresh failure warns without hiding a completed provider action", async () => {
    const h = await harness({ audit: { insertEntry: () => 1, finishEntry: () => false } });
    const p = await proposal(h);
    const action = h.service.confirm({ proposalId: p.proposalId, approved: true }, profileId, "window-1");
    const accepted = await action;
    const result = await finish(h, accepted.operationId!);
    expect(result.result).toMatchObject({ status: "completed", warning: expect.stringContaining("audit outcome") });
    expect(h.manager.executePullRequestAction).toHaveBeenCalledTimes(1);
  });

  const identifiedSnapshot = {
    ...snapshot(),
    githubNodeId: "pr-node",
    githubRestId: 700,
    url: "https://github.com/owner/repo/pull/42",
    source: { ...snapshot().source, repositoryId: 800 },
    target: { ...snapshot().target, repositoryId: 900 },
  };
  test.each([
    { prKey: "conn:owner/repo:99" },
    { snapshot: { ...identifiedSnapshot, connectionId: "other-account" } },
    { snapshot: { ...identifiedSnapshot, number: 99 } },
    { snapshot: { ...identifiedSnapshot, repository: "owner/other-repo" } },
    { snapshot: { ...identifiedSnapshot, url: "https://ghe.example/owner/repo/pull/42" } },
    { snapshot: { ...identifiedSnapshot, githubNodeId: "different-node" } },
    { snapshot: { ...identifiedSnapshot, githubRestId: 701 } },
    { snapshot: { ...identifiedSnapshot, source: { ...identifiedSnapshot.source, repositoryId: 801 } } },
    { snapshot: { ...identifiedSnapshot, target: { ...identifiedSnapshot.target, repositoryId: 901 } } },
  ])("does not report success for provider output with a different PR identity (%o)", async (differentIdentity) => {
    const h = await harness();
    h.manager.getPullRequestActionSnapshot.mockResolvedValue(identifiedSnapshot);
    const p = await proposal(h);
    h.manager.executePullRequestAction.mockResolvedValueOnce({
      provider: "github",
      prKey,
      action: "merge",
      status: "completed",
      message: "Merged.",
      ...differentIdentity,
    });

    const action = await h.service.confirm({ proposalId: p.proposalId, approved: true }, profileId, "window-1");
    const result = await finish(h, action.operationId!);
    expect(result.result).toMatchObject({
      prKey,
      status: "accepted",
      warning: "Provider returned an invalid action result.",
    });
    expect(h.manager.executePullRequestAction).toHaveBeenCalledOnce();
  });

  test("failed provider outcome is audited as failure", async () => {
    const finishEntry = vi.fn(() => true);
    const h = await harness({ audit: { insertEntry: () => 1, finishEntry } });
    const p = await proposal(h);
    h.manager.executePullRequestAction.mockResolvedValue({
      provider: "github",
      prKey,
      action: "merge",
      status: "failed",
      message: "Provider rejected the request.",
    });
    const decision = await h.service.confirm({ proposalId: p.proposalId, approved: true }, profileId, "window-1");
    const result = await finish(h, decision.operationId!);
    expect(finishEntry).toHaveBeenLastCalledWith(
      1,
      expect.objectContaining({ success: false, errorMessage: "Provider rejected the request." }),
    );
    expect(result.result).toMatchObject({ status: "failed" });
  });

  test.each(["completed", "accepted"] as const)(
    "persists a %s provider outcome before GitHub refresh finishes",
    async (status) => {
      let finishRefresh = () => {};
      const refresh = new Promise<void>((resolve) => {
        finishRefresh = resolve;
      });
      const refreshGitHub = vi.fn(() => refresh);
      const finishEntry = vi.fn(() => true);
      const h = await harness({ refreshGitHub, audit: { insertEntry: () => 1, finishEntry } });
      const message = status === "completed" ? "Merged." : "GitHub did not confirm the result.";
      h.manager.executePullRequestAction.mockResolvedValueOnce({
        provider: "github",
        prKey,
        action: "merge",
        status,
        message,
      });
      const pending = await proposal(h);
      const confirmation = await h.service.confirm(
        { proposalId: pending.proposalId, approved: true },
        profileId,
        "window-1",
      );
      try {
        await vi.waitFor(() => expect(refreshGitHub).toHaveBeenCalledOnce());
        const operation = JSON.parse(
          await readFile(path.join(h.dir, "operations", `${confirmation.operationId}.json`), "utf8"),
        );
        expect(operation.status).toBe("running");
        expect(recoverReviewPrActionResult(operation)).toMatchObject({
          status: "succeeded",
          result: { provider: "github", prKey, action: "merge", status },
        });
        expect(finishEntry).toHaveBeenLastCalledWith(
          1,
          expect.objectContaining({
            success: status === "completed",
            errorMessage: status === "accepted" ? message : null,
            details: { outcome: status },
          }),
        );
      } finally {
        finishRefresh();
        await finish(h, confirmation.operationId!);
      }
    },
  );

  test("a restarted service recovers the execution status by proposal ID and expires pending proposals", async () => {
    const h = await harness();
    const accepted = await h.service.startProposal(
      { action: "merge", options: {}, idempotencyKey: "restart-proposal-key" },
      { profileId, workspaceId: "workspace-a", requester: { source: "mcp", agent: "test", panelId: "panel" } },
    );
    const original = await finish(h, accepted.operationId);
    expect(original.status).toBe("succeeded");
    const emitFinished = vi.fn();
    const restart = async (interruptedOperationId?: string) => {
      const operations = createOperationRegistry({
        dir: path.join(h.dir, "operations"),
        log: noopLog,
        emitFinished,
        onChange() {},
      });
      await operations.load(async (record) => {
        expect(record.operationId).toBe(interruptedOperationId);
        return (
          recoverReviewPrActionResult(record) ?? {
            status: "interrupted",
            error: { code: "interrupted", message: "Check the pull request before retrying." },
          }
        );
      });
      return createReviewPrActionService({
        getState: () => ({ workspaces: h.workspaces, profiles: [{ id: profileId }] }),
        locate(workspaceId, requestedProfile) {
          const workspace = h.workspaces.find((item) => item.id === workspaceId);
          if (!workspace || requestedProfile !== profileId) throw new Error("Workspace unavailable.");
          return { workspace, provider: "github", manager: h.manager, profileId };
        },
        operations,
        auditStores: { github: { insertEntry: () => 2, finishEntry: () => true } },
        refreshAzure: async () => {},
        refreshGitHub: async () => {},
        broadcastState() {},
        log: noopLog,
      });
    };
    let restarted = await restart();
    expect(restarted.stateFor().pending).toEqual([]);
    expect(restarted.lookupStatus(accepted.operationId, profileId, "workspace-a")).toMatchObject({
      status: "expired",
      reason: "runtime_restarted",
    });
    const proposalId = String(original.result?.proposalId);
    expect(restarted.lookupProposalAccess(proposalId, profileId)).toEqual({ status: "expired" });
    const decision = await h.service.confirm({ proposalId, approved: true }, profileId, "window-1");
    const result = await finish(h, decision.operationId!);
    expect(
      recoverReviewPrActionResult({
        ...result,
        artifacts: {
          providerOutcome: {
            ...result.result,
            snapshot: { ...snapshot(), connectionId: "another-connection" },
          },
        },
      }),
    ).toBeNull();
    restarted = await restart();
    expect(restarted.lookupStatus(proposalId, profileId, "workspace-a")).toMatchObject({
      status: result.status,
      operationId: decision.operationId,
      result: result.result,
    });
    expect(restarted.lookupProposalAccess(proposalId, profileId)).toEqual({
      status: "started",
      operationId: decision.operationId,
    });
    expect(restarted.lookupProposalAccess(proposalId, "another-profile")).toBeNull();
    expect(restarted.lookupStatus(proposalId, profileId, "workspace-b")).toEqual({
      status: "unavailable",
      reason: "unknown",
    });
    await writeFile(
      path.join(h.dir, "operations", `${result.operationId}.json`),
      JSON.stringify({ ...result, status: "running", result: undefined, finishedAt: undefined }),
    );
    restarted = await restart(result.operationId);
    expect(emitFinished).toHaveBeenLastCalledWith(
      expect.objectContaining({
        operationId: result.operationId,
        result: expect.objectContaining({ status: "completed" }),
      }),
    );
    expect(restarted.lookupStatus(proposalId, profileId, "workspace-a")).toMatchObject({
      status: "succeeded",
      operationId: result.operationId,
      result: result.result,
    });
    await writeFile(
      path.join(h.dir, "operations", `${result.operationId}.json`),
      JSON.stringify({ ...result, status: "running", artifacts: {}, result: undefined, finishedAt: undefined }),
    );
    restarted = await restart(result.operationId);
    expect(restarted.lookupStatus(proposalId, profileId, "workspace-a")).toMatchObject({
      status: "interrupted",
      operationId: result.operationId,
      error: { code: "interrupted" },
    });
    expect(restarted.lookupProposalAccess(proposalId, profileId)?.operationId).toBe(result.operationId);
    expect(h.manager.executePullRequestAction).toHaveBeenCalledOnce();
  });
});

describe("review PR actions for GitLab (registry-routed)", () => {
  async function gitlabRun(options: { refreshGitLab?: () => Promise<unknown> } = {}) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "strideterm-pr-action-gitlab-"));
    rootPaths.push(dir);
    const operations = createOperationRegistry({
      dir: path.join(dir, "operations"),
      log: noopLog,
      emitFinished() {},
      onChange() {},
    });
    const glKey = "gl-conn:77:5";
    const workspace = {
      id: "gl-workspace",
      name: "GitLab MR",
      cwd: "C:/fake/gl",
      profileId,
      panels: [],
      review: {
        provider: "gitlab",
        prKey: glKey,
        connectionId: "gl-conn",
        sourceRepository: { fullName: "group/sub/project" },
        pullRequest: { sourceRefName: "refs/heads/feature" },
      },
    } as unknown as WorkspaceState;
    const glSnapshot: ReviewPrActionSnapshot = {
      ...snapshot(),
      provider: "gitlab",
      prKey: glKey,
      connectionId: "gl-conn",
      repository: "group/sub/project",
      number: 5,
      source: { repository: "group/sub/project", branch: "feature", sha: "head" },
      target: { repository: "group/sub/project", branch: "main", sha: "base" },
      supportedActions: ["approve"],
    };
    const manager = {
      getPullRequestActionSnapshot: vi.fn(async () => glSnapshot),
      executePullRequestAction: vi.fn(async () => ({
        provider: "gitlab",
        prKey: glKey,
        action: "approve",
        status: "completed",
        message: "Approved.",
      })),
    };
    const insertEntry = vi.fn(() => 9);
    const refreshAzure = vi.fn(async () => {});
    const refreshGitHub = vi.fn(async () => {});
    const refreshGitLab = vi.fn(options.refreshGitLab || (async () => {}));
    const service = createReviewPrActionService({
      getState: () => ({ workspaces: [workspace], profiles: [{ id: profileId }] }),
      locate: () => ({ workspace, provider: "gitlab", manager, profileId }),
      operations,
      auditStores: { gitlab: { insertEntry, finishEntry: () => true } },
      refreshAzure,
      refreshGitHub,
      refreshGitLab,
      broadcastState() {},
      log: noopLog,
    });
    const proposalOp = await service.startProposal(
      { action: "approve", options: {}, idempotencyKey: "gl-key" },
      { profileId, workspaceId: workspace.id, requester: { source: "mcp", agent: "test", panelId: "panel" } },
    );
    let record;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      record = operations.get(proposalOp.operationId, profileId);
      if (record?.status === "succeeded") break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(record?.status, record?.error?.message).toBe("succeeded");
    const proposalId = String(record?.result?.proposalId || "");
    const confirmation = await service.confirm({ proposalId, approved: true }, profileId, "window-gl");
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const operation = operations.get(confirmation.operationId!, profileId);
      if (operation?.status === "succeeded" || operation?.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    let outcome;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      outcome = operations.get(confirmation.operationId!, profileId);
      if (outcome?.status === "succeeded" || outcome?.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return { record, outcome, insertEntry, refreshAzure, refreshGitHub, refreshGitLab };
  }

  test("writes the GitLab audit store with the namespace/project split and refreshes GitLab only", async () => {
    const { record, insertEntry, refreshAzure, refreshGitHub, refreshGitLab } = await gitlabRun();
    expect(insertEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "gl-conn",
        owner: "group/sub",
        repository: "project",
        organization: "",
        // The GitLab audit table keys on these, so an MCP action row is found by project and MR like any API call.
        projectId: "77",
        projectPath: "group/sub/project",
        mrIid: "5",
      }),
    );
    expect(refreshGitLab).toHaveBeenCalledTimes(1);
    expect(refreshAzure).not.toHaveBeenCalled();
    expect(refreshGitHub).not.toHaveBeenCalled();
    expect(JSON.stringify(record?.result)).toContain("merge request head SHA");
    expect(JSON.stringify(record?.result)).toContain("MR !5");
  });

  test("a failing GitLab refresh is reported as a warning, not as a failed action", async () => {
    const { outcome } = await gitlabRun({
      refreshGitLab: async () => {
        throw new Error("refresh boom");
      },
    });
    expect(outcome?.status).toBe("succeeded");
    expect(outcome?.result).toMatchObject({ status: "completed" });
    expect(JSON.stringify(outcome?.result)).toMatch(/provider state refresh failed: refresh boom/);
  });
});
