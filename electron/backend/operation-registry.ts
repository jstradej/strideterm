/// <reference types="node" />
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { redactSecrets, type Logger } from "./logger.js";
import { writeFileAtomic } from "./shared/fs-durable.js";
import { INTERNAL_MCP_ERROR_CODES } from "../shared/internal-mcp.js";
import {
  OPERATION_LAST_RESULT_TTL_MS,
  type OperationFinished,
  type OperationRunning,
  type OperationStatus,
  type OperationFailureClassification,
  type OperationsState,
} from "../shared/operation-events.js";

/**
 * The runtime's one mechanism for an action that can outlive a 30 s request:
 * accept → answer at once with an id → run inside the runtime → one result.
 *
 * Every operation is a JSON file (`<dir>/<operationId>.json`, tmp + rename)
 * written BEFORE the caller is answered, so an accepted request survives a
 * restart. The same file is the idempotency record: it is looked up by
 * (profile, origin workspace, key) and is deleted only together with the
 * workspace the operation created (`removeForWorkspace`), or by an explicit
 * `discard` of an operation that produced nothing. Nothing here expires it —
 * a 24 h replay window of the OUTCOME is a separate, in-payload concern.
 *
 * Task-specific steps and data live in the handler that runs the operation
 * (`intent`, `artifacts`, `step`); the registry only persists and reports them.
 */

export interface OperationRecord {
  operationId: string;
  kind: string;
  /** Effective profile the operation was accepted in; never changes afterwards. */
  profileId: string;
  /** The workspace the request came from; idempotency keys are scoped to (profile, this). */
  originWorkspaceId: string;
  idempotencyKey: string;
  /** Other requests coalesced into the same operation, scoped like the original key. */
  replayKeys?: string[];
  inputHash: string;
  status: OperationStatus;
  step: string;
  /** Reserved up front so a restart can find what a half-finished run created. */
  intent: Record<string, unknown>;
  /** What the run has already created on disk or in state, recorded as it goes. */
  artifacts: Record<string, unknown>;
  /** The workspace this operation created; deleting it deletes this record. */
  workspaceId?: string;
  result?: Record<string, unknown>;
  error?: OperationError;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface OperationHandle {
  readonly record: Readonly<OperationRecord>;
  /** Persist a step / artifact change. Throws when the file cannot be written. */
  update(patch: {
    step?: string;
    artifacts?: Record<string, unknown>;
    workspaceId?: string;
    status?: OperationStatus;
  }): Promise<void>;
}

export type OperationRunner = (handle: OperationHandle) => Promise<Record<string, unknown>>;

export interface OperationError {
  code: string;
  message: string;
  classification?: OperationFailureClassification;
  warnings?: string[];
  conflicts?: string[];
  rawOutput?: string;
}

export type OperationOutcome =
  | { status: "succeeded"; result: Record<string, unknown>; workspaceId?: string }
  | { status: "failed" | "interrupted"; error: OperationError; workspaceId?: string };

export class OperationIdempotencyConflictError extends Error {
  readonly code = "idempotency_conflict";
  constructor(readonly operationId: string) {
    super("This idempotency key was already used with a different request.");
    this.name = "OperationIdempotencyConflictError";
  }
}

export interface OperationRegistryOptions {
  dir: string;
  log: Logger;
  /** Called once per finished run, after the payload carries it. */
  emitFinished: (event: OperationFinished) => void;
  /** The payload changed (an operation started, advanced or finished). */
  onChange: () => void;
  now?: () => number;
}

export interface AcceptInput {
  kind: string;
  profileId: string;
  originWorkspaceId: string;
  idempotencyKey: string;
  inputHash: string;
  initialStep: string;
  intent: Record<string, unknown>;
}

export interface AcceptResult {
  record: OperationRecord;
  /** True when the key already named this exact request: nothing new was started. */
  replayed: boolean;
}

function keyOf(profileId: string, originWorkspaceId: string, idempotencyKey: string): string {
  return JSON.stringify([profileId, originWorkspaceId, idempotencyKey]);
}

const STABLE_ERROR_CODES: ReadonlySet<string> = new Set(INTERNAL_MCP_ERROR_CODES);

// Raw errno codes (EPERM, ENOENT, ...) are not part of the contract an agent can act on.
function errorOf(err: unknown): OperationError {
  const details = err as {
    code?: unknown;
    name?: unknown;
    classification?: unknown;
    warnings?: unknown;
    conflicts?: unknown;
    rawOutput?: unknown;
  };
  const code = typeof details?.code === "string" ? details.code : "";
  const candidate = details?.classification;
  const classification: OperationFailureClassification =
    candidate === "blocked" ||
    candidate === "cancelled" ||
    candidate === "partial" ||
    candidate === "failed" ||
    candidate === "interrupted"
      ? candidate
      : code === "cancelled" || code === "canceled" || details?.name === "AbortError"
        ? "cancelled"
        : "failed";
  // Operation errors are persisted and replayed to a different client after
  // reconnect. Apply the same credential redaction used by the log formatter
  // before any of these strings enter that durable record.
  const message = redactSecrets(err instanceof Error ? err.message : String(err));
  const warnings = Array.isArray(details?.warnings)
    ? details.warnings
        .map(String)
        .map((value) => redactSecrets(value).slice(0, 1000))
        .slice(0, 20)
    : undefined;
  const conflicts = Array.isArray(details?.conflicts)
    ? details.conflicts
        .map(String)
        .map((value) => redactSecrets(value).slice(0, 1000))
        .slice(0, 100)
    : undefined;
  const rawOutput = typeof details?.rawOutput === "string" ? redactSecrets(details.rawOutput).slice(-6000) : undefined;
  return {
    code: STABLE_ERROR_CODES.has(code) ? code : code === "git_operation_failed" ? code : "internal_error",
    message: message.slice(0, 6000),
    classification,
    ...(warnings?.length ? { warnings } : {}),
    ...(conflicts?.length ? { conflicts } : {}),
    ...(rawOutput ? { rawOutput } : {}),
  };
}

function isTerminal(status: OperationStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "interrupted";
}

export function createOperationRegistry(options: OperationRegistryOptions) {
  const { dir, log, emitFinished, onChange } = options;
  const now = options.now ?? Date.now;
  const records = new Map<string, OperationRecord>();
  const byKey = new Map<string, string>();
  const running = new Set<string>();
  const executions = new Map<string, Promise<void>>();
  const removeOnFinish = new Set<string>();

  const fileOf = (operationId: string): string => path.join(dir, `${operationId}.json`);

  // A second client can join while a step or the final outcome is being written.
  // Serialize changes to that one file so each write includes the preceding changes.
  const writes = new WeakMap<OperationRecord, Promise<unknown>>();
  function serialize<T>(record: OperationRecord, change: () => Promise<T>): Promise<T> {
    const previous = writes.get(record);
    const result = previous ? previous.then(change, change) : change();
    writes.set(record, result);
    return result;
  }

  async function write(record: OperationRecord): Promise<void> {
    await fs.mkdir(dir, { recursive: true });
    await writeFileAtomic(fileOf(record.operationId), `${JSON.stringify(record, null, 2)}\n`);
  }

  function persist(record: OperationRecord, patch?: Partial<OperationRecord>): Promise<void> {
    return serialize(record, async () => {
      await write(patch ? { ...record, ...patch } : record);
      if (patch) Object.assign(record, patch);
    });
  }

  function index(record: OperationRecord): void {
    records.set(record.operationId, record);
    for (const key of [record.idempotencyKey, ...(record.replayKeys ?? [])])
      byKey.set(keyOf(record.profileId, record.originWorkspaceId, key), record.operationId);
  }

  function rememberReplayKey(record: OperationRecord, idempotencyKey: string): Promise<void> {
    if (records.get(record.operationId) !== record) throw new Error("The operation is no longer available.");
    if (record.idempotencyKey === idempotencyKey || record.replayKeys?.includes(idempotencyKey))
      return Promise.resolve();
    const key = keyOf(record.profileId, record.originWorkspaceId, idempotencyKey);
    const owner = byKey.get(key);
    if (owner && owner !== record.operationId) throw new OperationIdempotencyConflictError(owner);
    // Reserve immediately, but never acknowledge the retry before its key is durable.
    byKey.set(key, record.operationId);
    return serialize(record, async () => {
      if (records.get(record.operationId) !== record || byKey.get(key) !== record.operationId) {
        if (byKey.get(key) === record.operationId) byKey.delete(key);
        throw new Error("The operation is no longer available.");
      }
      if (record.replayKeys?.includes(idempotencyKey)) return;
      const replayKeys = [...(record.replayKeys ?? []), idempotencyKey];
      try {
        await write({ ...record, replayKeys });
        record.replayKeys = replayKeys;
      } catch (error) {
        byKey.delete(key);
        throw error;
      }
    });
  }

  function outcomeOf(record: OperationRecord): OperationFinished | null {
    if (!isTerminal(record.status) || !record.finishedAt) return null;
    const base = {
      operationId: record.operationId,
      kind: record.kind,
      profileId: record.profileId,
      ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
      ...(typeof record.intent.rootPath === "string" ? { rootPath: record.intent.rootPath } : {}),
      finishedAt: record.finishedAt,
    };
    if (record.status === "succeeded") return { ...base, result: record.result ?? {} };
    return { ...base, error: record.error ?? { code: record.status, message: `The operation ${record.status}.` } };
  }

  async function finish(record: OperationRecord, outcome: OperationOutcome): Promise<void> {
    const finishedAt = new Date(now()).toISOString();
    const settled: Partial<OperationRecord> = {
      ...(outcome.workspaceId ? { workspaceId: outcome.workspaceId } : {}),
      status: outcome.status,
      step: outcome.status === "succeeded" ? "ready" : outcome.status,
      finishedAt,
      updatedAt: finishedAt,
      ...(outcome.status === "succeeded"
        ? { result: outcome.result, error: undefined }
        : { result: undefined, error: outcome.error }),
    };
    // The terminal state is persisted from a copy and published to the record, the payload and the event
    // together, so nothing reads "succeeded" while the payload still lists the operation as running.
    try {
      await persist(record, settled);
    } catch (err) {
      Object.assign(record, settled);
      log.error("operation outcome could not be persisted", {
        operationId: record.operationId,
        err: errorOf(err).message,
      });
    }
    running.delete(record.operationId);
    onChange();
    const event = outcomeOf(record);
    if (event) {
      try {
        emitFinished(event);
      } catch (err) {
        log.error("operation result could not be published", {
          operationId: record.operationId,
          err: errorOf(err).message,
        });
      }
    }
    if (removeOnFinish.delete(record.operationId)) await dropRecord(record);
  }

  async function execute(record: OperationRecord, runner: OperationRunner): Promise<void> {
    const handle: OperationHandle = {
      get record() {
        return record;
      },
      async update(patch) {
        if (patch.step !== undefined) record.step = patch.step;
        if (patch.status !== undefined) record.status = patch.status;
        if (patch.workspaceId !== undefined) record.workspaceId = patch.workspaceId;
        if (patch.artifacts) record.artifacts = { ...record.artifacts, ...patch.artifacts };
        record.updatedAt = new Date(now()).toISOString();
        await persist(record);
        onChange();
      },
    };
    try {
      const result = await runner(handle);
      await finish(record, { status: "succeeded", result });
    } catch (err) {
      const error = errorOf(err);
      log.warn("operation failed", {
        operationId: record.operationId,
        kind: record.kind,
        profileId: record.profileId,
        originWorkspaceId: record.originWorkspaceId,
        ...(typeof record.intent.rootPath === "string" ? { rootPath: record.intent.rootPath } : {}),
        step: record.step,
        durationMs: Math.max(0, now() - Date.parse(record.createdAt)),
        ...error,
      });
      await finish(record, {
        status: "failed",
        error,
        ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
      });
    }
  }

  function begin(record: OperationRecord, runner: OperationRunner): void {
    record.status = "running";
    onChange();
    const completion = execute(record, runner).finally(() => executions.delete(record.operationId));
    executions.set(record.operationId, completion);
    void completion.catch((err: unknown) => {
      log.error("operation execution failed to settle", {
        operationId: record.operationId,
        err: errorOf(err).message,
      });
    });
  }

  async function resume(
    record: OperationRecord,
    step: string,
    runner: OperationRunner,
    workspaceId?: string,
  ): Promise<void> {
    const { operationId } = record;
    const accepted: Partial<OperationRecord> = {
      status: "accepted",
      step,
      ...(workspaceId && { workspaceId }),
      finishedAt: undefined,
      error: undefined,
      updatedAt: new Date(now()).toISOString(),
    };
    running.add(operationId);
    try {
      await persist(record, accepted);
    } catch (error) {
      running.delete(operationId);
      throw error;
    }
    begin(record, runner);
  }

  function dropRecord(record: OperationRecord): Promise<boolean> {
    return serialize(record, async () => {
      try {
        await fs.rm(fileOf(record.operationId), { force: true });
      } catch (err) {
        log.warn("operation record could not be removed", {
          operationId: record.operationId,
          err: errorOf(err).message,
        });
        return false;
      }
      // A concurrent discard may have already removed this record and released its key.
      if (!records.delete(record.operationId)) return true;
      for (const value of [record.idempotencyKey, ...(record.replayKeys ?? [])]) {
        const key = keyOf(record.profileId, record.originWorkspaceId, value);
        if (byKey.get(key) === record.operationId) byKey.delete(key);
      }
      onChange();
      return true;
    });
  }

  function getRecord(operationId: string, profileId: string): OperationRecord | null {
    const record = records.get(operationId);
    return record && record.profileId === profileId ? record : null;
  }

  return {
    /**
     * Read every persisted operation. One that was still accepted or running
     * when the process ended is handed to `reconcile`, which decides what the
     * evidence says (anything it does not settle becomes `interrupted`).
     */
    async load(reconcile: (record: OperationRecord) => Promise<OperationOutcome>): Promise<void> {
      let names: string[];
      try {
        names = await fs.readdir(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT")
          log.warn("operations dir unreadable", { err: errorOf(err).message });
        return;
      }
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        let record: OperationRecord;
        try {
          record = JSON.parse(await fs.readFile(path.join(dir, name), "utf8")) as OperationRecord;
          if (!record?.operationId || !record.kind || !record.profileId) throw new Error("not an operation record");
        } catch (err) {
          log.warn("operation record skipped", { name, err: errorOf(err).message });
          continue;
        }
        index(record);
        if (isTerminal(record.status)) continue;
        let outcome: Awaited<ReturnType<typeof reconcile>>;
        try {
          outcome = await reconcile(record);
        } catch (err) {
          const error = errorOf(err);
          outcome = { status: "interrupted", error: { ...error, code: "interrupted" } };
        }
        await finish(record, outcome);
      }
    },

    async accept(input: AcceptInput, runner: OperationRunner): Promise<AcceptResult> {
      const key = keyOf(input.profileId, input.originWorkspaceId, input.idempotencyKey);
      const existingId = byKey.get(key);
      if (existingId) {
        const existing = records.get(existingId)!;
        if (existing.inputHash !== input.inputHash) throw new OperationIdempotencyConflictError(existingId);
        if (existing.idempotencyKey !== input.idempotencyKey) await rememberReplayKey(existing, input.idempotencyKey);
        return { record: existing, replayed: true };
      }
      const stamp = new Date(now()).toISOString();
      const record: OperationRecord = {
        operationId: `op-${randomUUID()}`,
        kind: input.kind,
        profileId: input.profileId,
        originWorkspaceId: input.originWorkspaceId,
        idempotencyKey: input.idempotencyKey,
        inputHash: input.inputHash,
        status: "accepted",
        step: input.initialStep,
        intent: input.intent,
        artifacts: {},
        createdAt: stamp,
        updatedAt: stamp,
      };
      // Indexed before the write so a concurrent retry of the same key finds this record
      // instead of racing to accept a second one.
      index(record);
      running.add(record.operationId);
      try {
        await persist(record);
      } catch (err) {
        records.delete(record.operationId);
        byKey.delete(key);
        running.delete(record.operationId);
        throw err;
      }
      begin(record, runner);
      return { record, replayed: false };
    },

    get: getRecord,
    rememberReplayKey,

    /** Any profile's record: for the runtime's own profile check, never for a client. */
    find(operationId: string): OperationRecord | null {
      return records.get(operationId) ?? null;
    },

    /** The operation an idempotency key already names, whatever its state. */
    findByKey(profileId: string, originWorkspaceId: string, idempotencyKey: string): OperationRecord | null {
      const id = byKey.get(keyOf(profileId, originWorkspaceId, idempotencyKey));
      return id ? (records.get(id) ?? null) : null;
    },

    isRunning(operationId: string): boolean {
      return running.has(operationId);
    },

    async waitForCompletion(operationId: string): Promise<void> {
      await executions.get(operationId);
    },

    /** Retry an operation whose runner durably records its intent before producing artifacts. */
    async restartBeforeArtifacts(
      operationId: string,
      profileId: string,
      step: string,
      runner: OperationRunner,
    ): Promise<boolean> {
      const record = getRecord(operationId, profileId);
      if (
        !record ||
        running.has(operationId) ||
        executions.has(operationId) ||
        record.workspaceId ||
        Object.keys(record.artifacts).length ||
        (record.status !== "failed" && record.status !== "interrupted")
      ) {
        return false;
      }
      await resume(record, step, runner);
      return true;
    },

    /** Settle a failed or interrupted creation once its recovered workspace is durable. */
    async confirmRecoveredWorkspace(
      operationId: string,
      profileId: string,
      workspaceId: string,
      runner?: OperationRunner,
    ): Promise<void> {
      const record = getRecord(operationId, profileId);
      if (
        !record ||
        running.has(operationId) ||
        executions.has(operationId) ||
        (record.workspaceId && (!runner || record.workspaceId !== workspaceId)) ||
        (record.status !== "failed" && record.status !== "interrupted")
      ) {
        throw new Error("The operation cannot be confirmed as recovered.");
      }
      if (runner) {
        await resume(record, "workspace-saved", runner, workspaceId);
        return;
      }
      running.add(operationId);
      await finish(record, { status: "succeeded", workspaceId, result: { workspaceId } });
    },

    /** Operations of one profile, newest first. */
    list(profileId: string): OperationRecord[] {
      return [...records.values()]
        .filter((record) => record.profileId === profileId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },

    /** The payload slice: what runs now and the outcomes of the last 24 h. */
    snapshot(): OperationsState {
      const cutoff = now() - OPERATION_LAST_RESULT_TTL_MS;
      const runningNow: OperationRunning[] = [];
      const lastResults: OperationFinished[] = [];
      for (const record of records.values()) {
        if (!isTerminal(record.status)) {
          runningNow.push({
            operationId: record.operationId,
            kind: record.kind,
            profileId: record.profileId,
            step: record.step,
            ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
            ...(typeof record.intent.rootPath === "string" ? { rootPath: record.intent.rootPath } : {}),
            startedAt: record.createdAt,
          });
          continue;
        }
        const outcome = outcomeOf(record);
        if (outcome && Date.parse(outcome.finishedAt) >= cutoff) lastResults.push(outcome);
      }
      return { running: runningNow, lastResults };
    },

    /** Forget the operations that created `workspaceId`; their idempotency records go with it. */
    async removeForWorkspace(workspaceId: string): Promise<void> {
      for (const record of [...records.values()]) {
        if (record.workspaceId !== workspaceId && record.intent.reservedWorkspaceId !== workspaceId) continue;
        // A running operation owns its record until it settles; it is dropped then instead of living on for good.
        if (isTerminal(record.status)) await dropRecord(record);
        else removeOnFinish.add(record.operationId);
      }
    },

    /** Drop an operation that produced no workspace. Refuses a running one or one that owns a workspace. */
    async discard(operationId: string, profileId: string): Promise<boolean> {
      const record = getRecord(operationId, profileId);
      if (!record || running.has(operationId) || !isTerminal(record.status) || record.workspaceId) return false;
      return dropRecord(record);
    },
  };
}

export type OperationRegistry = ReturnType<typeof createOperationRegistry>;
