import { z } from "zod";
import { reviewCheckpointIdentitySchema, reviewCheckpointSchema } from "./github-review-checkpoint.js";
import { OPERATION_LAST_RESULT_TTL_MS } from "../../electron/shared/operation-events.js";

const prefix = "strideterm-github-review-checkpoint-pending-v1:";
const recordSchema = z
  .object({
    requestId: z.uuid(),
    operationId: z.string().min(1).optional(),
    expiresAt: z.number(),
    prKey: z.string().min(1),
    connectionId: z.string().min(1),
    identity: reviewCheckpointIdentitySchema,
    checkpoint: reviewCheckpointSchema,
    previous: z.string().nullable(),
  })
  .refine(
    (value) =>
      value.checkpoint.headSha === value.identity.headSha && value.checkpoint.baseSha === value.identity.baseSha,
  );

export type PendingReviewCheckpoint = z.infer<typeof recordSchema>;

export function readPendingReviewCheckpoints(storage: Storage): PendingReviewCheckpoint[] {
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
  const pending: PendingReviewCheckpoint[] = [];
  for (const key of keys) {
    if (!key?.startsWith(prefix)) continue;
    try {
      const parsed = recordSchema.safeParse(JSON.parse(storage.getItem(key) ?? "null"));
      if (parsed.success && parsed.data.expiresAt > Date.now() && key === prefix + parsed.data.requestId) {
        pending.push(parsed.data);
        continue;
      }
    } catch {
      // Ignore corrupt local entries and remove them with expired entries.
    }
    storage.removeItem(key);
  }
  return pending;
}

function makeRequestId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export function startPendingReviewCheckpoint(
  storage: Storage,
  candidate: Omit<PendingReviewCheckpoint, "requestId" | "operationId" | "expiresAt">,
): PendingReviewCheckpoint {
  if (readPendingReviewCheckpoints(storage).length >= 100) {
    throw new Error("Too many review checkpoints are awaiting confirmation.");
  }
  const pending = {
    ...candidate,
    requestId: makeRequestId(),
    expiresAt: Date.now() + OPERATION_LAST_RESULT_TTL_MS,
  };
  storage.setItem(prefix + pending.requestId, JSON.stringify(pending));
  return pending;
}

export function attachReviewCheckpointOperation(
  storage: Storage,
  pending: PendingReviewCheckpoint,
  operationId: string,
): void {
  const key = prefix + pending.requestId;
  // A result received before the confirmation response may already have removed this entry.
  if (storage.getItem(key) !== null) storage.setItem(key, JSON.stringify({ ...pending, operationId }));
}

export function removePendingReviewCheckpoint(storage: Storage, requestId: string): void {
  storage.removeItem(prefix + requestId);
}
