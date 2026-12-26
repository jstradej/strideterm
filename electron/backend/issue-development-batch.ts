import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  OPERATION_KIND_DEVELOPMENT_BATCH as kind,
  developmentLabel,
  type DevelopmentBatchInput,
  type DevelopmentBatchReceipt,
  type DevelopmentRequest,
  type StartIssueDevelopmentResult,
} from "../shared/issue-development.js";
import type { createOperationRegistry, OperationRecord } from "./operation-registry.js";
import type { AppState } from "../shared/types/state.js";
import { errorMessage } from "../shared/error-message.js";
import { getLogger } from "./logger.js";
import { agentProfileViewerId } from "./viewer-id.js";

const log = getLogger("issue-development-batch");

interface BatchContext {
  operations: Pick<ReturnType<typeof createOperationRegistry>, "get" | "list" | "accept" | "findByKey">;
  getWindowProfileId: (_windowId: string | undefined) => string | null;
  getState: () => AppState;
  start: (_item: DevelopmentRequest, _viewer: string) => Promise<StartIssueDevelopmentResult>;
  sessions: ReadonlyMap<string, { status: string }>;
  signals: ReadonlyMap<
    string,
    { activity: string; activeSubagents: number; turnActive: boolean; lastCommandFinishedAt?: number }
  >;
}
const originWorkspaceId = "issue-batch";
const terminal = new Set(["done", "completed", "failed", "stopped"]);

/** The setup operation finishing only proves that a terminal started. Keep its slot through
 * the first turn (or through the entire Worker/Judge run), including user-input waits. */
export function developmentOccupiesSlot(ctx: BatchContext, record: OperationRecord) {
  if (!record.finishedAt) return true;
  if (record.status !== "succeeded" || !record.result?.launched) return false;
  const workspace = ctx
    .getState()
    .workspaces.find((w) => w.id === record.workspaceId && (w.profileId || "default") === record.profileId);
  if (!workspace) return false;
  if (workspace.task) return !terminal.has(workspace.task.state);
  const sessionId = String(record.result.sessionId || "");
  if (ctx.sessions.get(sessionId)?.status !== "running") return false;
  const signal = ctx.signals.get(sessionId);
  if (!signal || signal.turnActive || signal.activeSubagents > 0) return true;
  // The terminal's "done" indicator fades after three seconds, possibly while another
  // issue is starting. An idle tab alone is not evidence that this turn finished.
  if (signal.activity === "idle" && (signal.lastCommandFinishedAt ?? 0) >= Date.parse(record.createdAt)) return false;
  return !["done", "failed", "error"].includes(signal.activity);
}

export function createDevelopmentBatch(ctx: BatchContext) {
  const { operations } = ctx;
  const controllers = new Map<string, AbortController>();
  const cancelledBeforeStart = new WeakSet<OperationRecord>();
  let stopped = false;
  async function developmentBatch(input: DevelopmentBatchInput, windowId?: string): Promise<DevelopmentBatchReceipt> {
    const profileId = ctx.getWindowProfileId(windowId);
    if (!profileId || stopped) throw new Error("Open a connected profile before launching a batch.");
    if (input.action === "cancel") {
      const op = operations.get(input.operationId, profileId);
      if (op?.kind !== kind) throw new Error("This batch is unavailable in this profile.");
      const controller = controllers.get(op.operationId);
      if (controller) controller.abort();
      // A retry can see the indexed operation while the registry is still persisting it.
      else if (!op.finishedAt) cancelledBeforeStart.add(op);
      return { operationId: op.operationId, replayed: !!op.finishedAt };
    }
    const { items, concurrency, idempotencyKey } = input;
    const inputHash = createHash("sha256").update(JSON.stringify({ items, concurrency })).digest("hex");
    const previous = operations.findByKey(profileId, originWorkspaceId, idempotencyKey);
    if (previous) {
      if (previous.kind !== kind || previous.inputHash !== inputHash)
        throw new Error("This request is already in use for a different batch.");
      return { operationId: previous.operationId, replayed: true };
    }
    if (operations.list(profileId).some((op) => op.kind === kind && !op.finishedAt))
      throw new Error("A batch is already running in this profile.");
    const viewer = agentProfileViewerId(profileId);
    const accepted = await operations.accept(
      {
        profileId,
        kind,
        originWorkspaceId,
        idempotencyKey,
        inputHash,
        initialStep: "Queued " + items.length + " issues",
        intent: { count: items.length, concurrency },
      },
      async (handle) => {
        const controller = new AbortController();
        controllers.set(handle.record.operationId, controller);
        if (cancelledBeforeStart.has(handle.record)) controller.abort();
        const failures: string[] = [];
        const pending = new Map<string, string>();
        let next = 0;
        const check = () => {
          for (const [id, label] of pending) {
            const op = operations.get(id, profileId);
            if (op && developmentOccupiesSlot(ctx, op)) continue;
            if (!op || op.status !== "succeeded") failures.push(label);
            pending.delete(id);
          }
        };
        try {
          // Only this loop starts jobs. Neither opening another window nor disconnecting a
          // phone can tear down the queue or duplicate an already accepted start.
          while (!stopped && !controller.signal.aborted && (pending.size || next < items.length)) {
            check();
            if (next < items.length && pending.size < concurrency) {
              const item = items[next++]!;
              const label = developmentLabel(item);
              try {
                const { operationId } = await ctx.start(item, viewer);
                pending.set(operationId, label);
              } catch (error) {
                // The result is broadcast, so it names the issue only; the reason goes to the log.
                log.warn("an issue of a batch could not be started", { issue: label, err: errorMessage(error) });
                failures.push(label);
              }
              await handle.update({
                step: next + " of " + items.length + " submitted · " + (items.length - next) + " queued",
                artifacts: { submitted: next },
              });
              continue;
            }
            if (pending.size)
              await delay(1000, undefined, { signal: controller.signal, ref: false }).catch((error) => {
                if (!controller.signal.aborted) throw error;
              });
          }
          if (stopped) throw new Error("Desktop stopped. Check the workspaces before submitting remaining issues.");
          check();
          return {
            count: items.length,
            submitted: next,
            skipped: items.length - next,
            failures,
            cancelled: controller.signal.aborted,
          };
        } finally {
          controllers.delete(handle.record.operationId);
        }
      },
    );
    return { operationId: accepted.record.operationId, replayed: accepted.replayed };
  }
  return {
    developmentBatch,
    stop() {
      stopped = true;
      for (const controller of controllers.values()) controller.abort();
    },
  };
}
