import { z } from "zod";
import { REVIEW_PROVIDER_IDS, type ReviewProviderId } from "./review-providers.js";
import {
  AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL,
  azureClosedPrCleanupFinishedSchema,
  type AzureClosedPrCleanupFinished,
} from "./azure-closed-pr-cleanup-events.js";

/**
 * "The closed-PR cleanup of a provider inbox workspace finished": the provider-neutral form of
 * `azure:closed-pr-cleanup:finished` (see `azure-closed-pr-cleanup-events.ts` for why the start call
 * answers at once and the outcome arrives as an event; the same rules hold: `profileId` is the
 * EFFECTIVE profile, exactly one of `result` / `error` is present, `runId` is what a client dedupes on).
 *
 * The Azure channel stays for older clients and is emitted for Azure DevOps runs only, with the
 * payload they know (no `provider`). Every run, Azure included, also emits this channel.
 */
export const CLOSED_PR_CLEANUP_FINISHED_CHANNEL = "closed-pr-cleanup:finished";

const closedPrCleanupResultSchema = z
  .object({
    deleted: z.number().int().min(0),
    skipped: z.array(z.object({ workspaceId: z.string(), name: z.string(), reason: z.string() }).strict()),
    errors: z.array(z.object({ workspaceId: z.string(), name: z.string(), error: z.string() }).strict()),
  })
  .strict();

const closedPrCleanupBase = {
  provider: z.enum(REVIEW_PROVIDER_IDS),
  runId: z.string().min(1),
  parentWorkspaceId: z.string().min(1),
  profileId: z.string().min(1),
  /** ISO timestamp of the end of the run. */
  finishedAt: z.string().min(1),
};

export const closedPrCleanupFinishedSchema = z
  .union([
    z.object({ ...closedPrCleanupBase, result: closedPrCleanupResultSchema }).strict(),
    z.object({ ...closedPrCleanupBase, error: z.string() }).strict(),
  ])
  .describe(CLOSED_PR_CLEANUP_FINISHED_CHANNEL);

export type ClosedPrCleanupFinished = z.infer<typeof closedPrCleanupFinishedSchema>;

/**
 * The runtime-only state payload for the generic cleanup: which parents are being cleaned (the provider is
 * part of the identity of a parent id, so an Azure and a GitLab inbox can never be confused) and the last
 * run of each. `azureClosedPrCleanup` stays in the payload beside it for older clients.
 */
export interface ClosedPrCleanupState {
  parents: Array<{ provider: ReviewProviderId; parentWorkspaceId: string }>;
  /** At most one per parent: the outcome its last run delivered as `closed-pr-cleanup:finished`. */
  lastRuns: ClosedPrCleanupFinished[];
}

/**
 * The payload an Azure DevOps run must also emit on `azure:closed-pr-cleanup:finished` so older clients
 * keep working: the same run without `provider`. `null` for any other provider (older clients never
 * knew them and their strict schema would refuse the extra field).
 */
export function azureCompatCleanupEvent(finished: ClosedPrCleanupFinished): AzureClosedPrCleanupFinished | null {
  if (finished.provider !== "azure-devops") return null;
  const { provider: _provider, ...legacy } = finished;
  return azureClosedPrCleanupFinishedSchema.parse(legacy);
}

export { AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL };
