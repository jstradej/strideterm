import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  developmentBatchSchema,
  startIssueDevelopmentSchema,
  OPERATION_KIND_ISSUE_DEVELOPMENT,
  type DevelopmentRequest,
} from "../shared/issue-development.js";
import { OPERATION_KIND_GITHUB_MCP_DEVELOPMENT } from "../shared/internal-mcp.js";
import { OPERATION_KIND_JIRA_DEVELOPMENT } from "../shared/jira-development.js";
import type { AppState } from "../shared/types/state.js";
import { createRuntimeOperations, type RuntimeOperationsCtx } from "./runtime-operations.js";
import { createDevelopmentBatch, developmentOccupiesSlot } from "./issue-development-batch.js";
import { createSessionId } from "./default-state.js";
import { createRuntimeTerminalEvents } from "./runtime-terminal-events.js";

const issue = (number: number) => ({
  source: {
    provider: "github",
    connectionId: "gh",
    repository: "repo/web",
    origin: "https://github.com",
    issueId: String(number),
    number,
  },
  target: {
    provider: "github",
    connectionId: "gh",
    owner: "repo",
    repo: "web",
    baseBranch: "main",
    newBranchName: "issue-" + number,
  },
  mode: "implement",
  agent: "codex",
  idempotencyKey: "issue-key-" + number,
});
const batch = { action: "start", idempotencyKey: "batch-key", items: [issue(1), issue(2), issue(3)], concurrency: 1 };

test("only accepts bounded batches with distinct issues, compatible agents and confirmed targets", () => {
  for (const patch of [
    { concurrency: 0 },
    { concurrency: 5 },
    { items: [] },
    { items: Array.from({ length: 21 }, (_, i) => issue(i + 1)) },
    { items: [issue(1), issue(1)] },
    { items: [issue(1), { ...issue(2), target: issue(1).target }] },
    { items: [{ ...issue(1), target: { ...issue(1).target, initialCommit: true } }] },
    { items: [{ ...issue(1), agent: null }] },
  ]) {
    expect(developmentBatchSchema.safeParse({ ...batch, ...patch }).success).toBe(false);
  }
  const different = { ...issue(1), target: { ...issue(1).target, repo: "different" } };
  expect(startIssueDevelopmentSchema.safeParse(different).success).toBe(false);
  expect(startIssueDevelopmentSchema.safeParse({ ...different, confirmDifferentRepository: true }).success).toBe(true);
  for (const patch of [
    { target: { ...issue(1).target, connectionId: "other" }, confirmDifferentRepository: true },
    { mode: "analyze", judge: "claude" },
    { agent: null, judge: "codex" },
    { agent: null, model: "codex" },
    { unknown: true },
  ]) {
    expect(startIssueDevelopmentSchema.safeParse({ ...issue(1), ...patch }).success).toBe(false);
  }
});

describe("issue development on the desktop host", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "issue-batch-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  function fixture() {
    const externalNotificationEvents = new EventEmitter();
    const notify = vi.fn();
    externalNotificationEvents.on("event", notify);
    const workspace = { id: "ws", name: "Branch", profileId: "p", panels: [{ id: "panel", title: "Codex" }] };
    const getState = () => ({ workspaces: [workspace] }) as unknown as AppState;
    const { operations, recoverOperation } = createRuntimeOperations({
      userDataPath: dir,
      shared: { events: new EventEmitter(), externalNotificationEvents },
      broadcastState: vi.fn(),
      getState,
    } as unknown as RuntimeOperationsCtx);
    const sessionId = createSessionId("ws", "panel");
    const signals = new Map<string, { activity: string; activeSubagents: number; turnActive: boolean }>();
    const launch = async (
      idempotencyKey: string,
      kind = OPERATION_KIND_ISSUE_DEVELOPMENT,
      profileId = "p",
      failure = false,
    ) => {
      const { record } = await operations.accept(
        {
          profileId,
          kind,
          originWorkspaceId: "test",
          idempotencyKey,
          inputHash: "1".repeat(64),
          initialStep: "checkout",
          intent: {},
        },
        async (handle) => {
          await handle.update({ workspaceId: "ws", step: "agent" });
          if (failure) throw new Error("private diagnostic");
          return {
            workspaceId: "ws",
            issueKey: "EX-7",
            launched: true,
            ...(kind === OPERATION_KIND_GITHUB_MCP_DEVELOPMENT ? { agentRunId: sessionId } : { sessionId }),
          };
        },
      );
      await operations.waitForCompletion(record.operationId);
      return record;
    };
    const start = vi.fn(async (item: DevelopmentRequest, _viewer: string) => {
      const record = await launch(item.idempotencyKey);
      return { started: true as const, operationId: record.operationId, replayed: false };
    });
    const ctx = {
      start,
      operations,
      signals,
      sessions: new Map([[sessionId, { status: "running" }]]),
      getWindowProfileId: (viewer?: string) => (viewer === "phone" ? "p" : "other"),
      getState,
    };
    return {
      ...createDevelopmentBatch(ctx),
      operations,
      recoverOperation,
      ctx,
      launch,
      start,
      notify,
      sessionId,
      signals,
      workspace,
    };
  }
  test("a cancellation from a simultaneous retry takes effect before the first launch", async () => {
    const f = fixture();
    const input = developmentBatchSchema.parse(batch);
    const first = f.developmentBatch(input, "phone");
    const { operationId, replayed } = await f.developmentBatch(input, "phone");
    expect(replayed).toBe(true);
    await f.developmentBatch({ action: "cancel", operationId }, "phone");
    expect(await first).toMatchObject({ operationId });
    if (f.start.mock.calls.length) await f.developmentBatch({ action: "cancel", operationId }, "phone");
    await f.operations.waitForCompletion(operationId);
    expect(f.start).not.toHaveBeenCalled();
    expect(f.operations.find(operationId)?.result).toMatchObject({ cancelled: true, submitted: 0, skipped: 3 });
  });
  test("a completed turn still frees its slot after the terminal's activity indicator fades", async () => {
    const f = fixture();
    const op = await f.launch("completed-turn");
    const terminal = createRuntimeTerminalEvents({
      late: { sessionSignals: f.signals },
      broadcastState: vi.fn(),
    } as never);
    const signal = {
      sessionId: f.sessionId,
      activity: "idle",
      turnActive: false,
      activeSubagents: 0,
      lastCommandFinishedAt: Date.parse(op.createdAt) - 1,
    };
    f.signals.set(f.sessionId, signal);
    expect(developmentOccupiesSlot(f.ctx, op)).toBe(true);
    vi.useFakeTimers();
    try {
      terminal.setSessionActivity(signal, "done");
      await vi.advanceTimersByTimeAsync(3500);
      expect(signal.activity).toBe("idle");
      expect(developmentOccupiesSlot(f.ctx, op)).toBe(false);
      signal.turnActive = true;
      expect(developmentOccupiesSlot(f.ctx, op)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  test("a retry reuses the host queue, cancellation leaves existing work alone and stays in its own profile", async () => {
    const f = fixture();
    const input = developmentBatchSchema.parse(batch);
    const first = await f.developmentBatch(input, "phone");
    const { operationId } = first;
    expect(await f.developmentBatch(input, "phone")).toEqual({ operationId, replayed: true });
    await expect(
      f.developmentBatch(developmentBatchSchema.parse({ ...batch, concurrency: 2 }), "phone"),
    ).rejects.toThrow("different batch");
    await expect(
      f.developmentBatch(developmentBatchSchema.parse({ ...batch, idempotencyKey: "another-key" }), "phone"),
    ).rejects.toThrow("already running");
    await expect(f.developmentBatch({ action: "cancel", operationId }, "other")).rejects.toThrow("unavailable");
    await vi.waitFor(() => expect(f.notify).toHaveBeenCalledTimes(1));
    expect(f.start).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: "issue-key-1" }), "agent-profile:p");
    await f.developmentBatch({ action: "cancel", operationId }, "phone");
    await f.operations.waitForCompletion(operationId);
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.operations.find(operationId)?.result).toMatchObject({ skipped: 2, cancelled: true });
    expect(f.ctx.sessions.get(f.sessionId)?.status).toBe("running");
  });
  test("limits starts through the first turn and reports provider rejection without its raw diagnostic", async () => {
    const f = fixture();
    f.start.mockRejectedValueOnce(new Error("private error"));
    const { operationId } = await f.developmentBatch(developmentBatchSchema.parse(batch), "phone");
    await vi.waitFor(() => expect(f.notify).toHaveBeenCalledTimes(1));
    const signal = { activity: "done", turnActive: false, activeSubagents: 1 };
    f.signals.set(f.sessionId, signal);
    const op = f.operations.list("p").find((item) => item.kind === OPERATION_KIND_ISSUE_DEVELOPMENT)!;
    expect(developmentOccupiesSlot(f.ctx, op)).toBe(true);
    expect(f.start).toHaveBeenCalledTimes(2);
    signal.activeSubagents = 0;
    expect(developmentOccupiesSlot(f.ctx, op)).toBe(false);
    Object.assign(f.workspace, { task: { state: "judge-evaluating" } });
    expect(developmentOccupiesSlot(f.ctx, op)).toBe(true);
    Object.assign(f.workspace, { task: { state: "completed" } });
    await f.operations.waitForCompletion(operationId);
    expect(f.start).toHaveBeenCalledTimes(3);
    const record = f.operations.find(operationId)!;
    expect(record.result).toMatchObject({ submitted: 3, failures: ["repo/web#1"] });
    expect(await f.recoverOperation(record)).toMatchObject({ status: "interrupted" });
  });
  test("targets the matching panel for Jira, issue and legacy MCP starts, filtering other profiles and errors", async () => {
    const f = fixture();
    for (const kind of [
      OPERATION_KIND_ISSUE_DEVELOPMENT,
      OPERATION_KIND_JIRA_DEVELOPMENT,
      OPERATION_KIND_GITHUB_MCP_DEVELOPMENT,
    ]) {
      const op = await f.launch(kind, kind);
      expect(f.notify).toHaveBeenLastCalledWith(
        expect.objectContaining({
          profileId: "p",
          workspaceId: "ws",
          sessionId: f.sessionId,
          panelId: "panel",
          kind: "progress",
          dedupeKey: "development-" + op.operationId,
        }),
      );
    }
    await f.launch("other-issue", OPERATION_KIND_ISSUE_DEVELOPMENT, "other");
    expect(f.notify).toHaveBeenCalledTimes(3);
    await f.launch("failed-issue", OPERATION_KIND_ISSUE_DEVELOPMENT, "p", true);
    expect(f.notify).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "error", workspaceId: "ws" }));
    expect(JSON.stringify(f.notify.mock.calls)).not.toContain("private diagnostic");
  });
});
