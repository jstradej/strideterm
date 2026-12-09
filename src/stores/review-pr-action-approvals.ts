import { computed, getCurrentScope, onScopeDispose, reactive, ref, watch, type ComputedRef, type Ref } from "vue";
import { reviewPrActionsStateSchema, type ReviewPrActionProposal } from "../../electron/shared/review-pr-actions.js";
import { z } from "zod";
import { operationFinishedSchema } from "../../electron/shared/operation-events.js";
import {
  REVIEW_PR_ACTION_OPERATION_KIND,
  reviewPrActionOutcomeSchema,
} from "../../electron/shared/review-pr-actions.js";
import {
  makeReviewCheckpoint,
  reviewCheckpointStorageKey,
  reviewCheckpointIdentitySchema,
  reviewCheckpointThreadStamp,
  writeReviewCheckpoint,
} from "../lib/github-review-checkpoint.js";
import {
  attachReviewCheckpointOperation,
  readPendingReviewCheckpoints,
  removePendingReviewCheckpoint,
  startPendingReviewCheckpoint,
} from "../lib/pending-review-checkpoints.js";
import type { Transport } from "../transport.js";
import { rlog } from "../lib/renderer-log.js";
import { useNotificationStore } from "./notifications.js";

type Context = {
  payload: { readonly value: unknown };
  myActiveProfileId: ComputedRef<string | null> | Ref<string | null>;
  getApi: () => Transport;
  getGitHubPrDetail?: (prKey: string) => unknown;
};

const checkpointDetailSchema = z.object({
  connectionId: z.string(),
  githubCheckpointComplete: z.literal(true),
  githubDiffRevision: reviewCheckpointIdentitySchema,
  changedFiles: z
    .array(
      z.object({
        path: z.string(),
        previousPath: z.string().optional(),
        reviewFileFingerprint: z.string().optional(),
      }),
    )
    .max(500),
  threads: z
    .array(
      z.object({
        id: z.number(),
        filePath: z.string().optional(),
        status: z.string().optional(),
        lineIsStale: z.boolean().optional(),
        comments: z.array(z.object({ id: z.number().optional() })).optional(),
      }),
    )
    .max(1000)
    .default([]),
});

export function createReviewPrActionApprovals(ctx: Context) {
  const busyProposalIds = reactive(new Set<string>());
  const now = ref(Date.now());
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const pendingProposals = computed<ReviewPrActionProposal[]>(() => {
    const currentTime = now.value;
    const profileId = ctx.myActiveProfileId.value;
    if (!profileId) return [];
    const raw = (ctx.payload.value as { reviewPrActions?: unknown } | null)?.reviewPrActions;
    const parsed = reviewPrActionsStateSchema.safeParse(raw);
    if (!parsed.success) return [];
    return parsed.data.pending.filter(
      (proposal) => proposal.profileId === profileId && Date.parse(proposal.expiresAt) > currentTime,
    );
  });

  watch(
    pendingProposals,
    (proposals) => {
      if (expiryTimer) clearTimeout(expiryTimer);
      const nextExpiry = Math.min(...proposals.map((proposal) => Date.parse(proposal.expiresAt)));
      if (!Number.isFinite(nextExpiry)) return;
      expiryTimer = setTimeout(
        () => {
          now.value = Date.now();
        },
        Math.max(1, Math.min(nextExpiry - Date.now(), 2_147_000_000)),
      );
    },
    { immediate: true },
  );
  if (getCurrentScope()) {
    onScopeDispose(() => {
      if (expiryTimer) clearTimeout(expiryTimer);
      expiryTimer = undefined;
    });
  }

  function captureCheckpoint(proposal: ReviewPrActionProposal) {
    if (
      proposal.provider !== "github" ||
      proposal.action !== "approve" ||
      proposal.profileId !== ctx.myActiveProfileId.value
    )
      return undefined;
    const parsed = checkpointDetailSchema.safeParse(ctx.getGitHubPrDetail?.(proposal.prKey));
    if (!parsed.success) return undefined;
    const detail = parsed.data;
    const revision = detail.githubDiffRevision;
    if (
      detail.connectionId !== proposal.snapshot.connectionId ||
      revision.headSha !== proposal.snapshot.source.sha ||
      revision.baseSha !== proposal.snapshot.target.sha
    )
      return undefined;
    const key = reviewCheckpointStorageKey(proposal.prKey, detail.connectionId, proposal.profileId, revision);
    const checkpoint = makeReviewCheckpoint(
      revision,
      detail.changedFiles,
      detail.threads
        .filter((thread) => thread.filePath)
        .map((thread) => ({ id: thread.id, stamp: reviewCheckpointThreadStamp(thread) })),
    );
    return key && checkpoint ? { key, checkpoint, identity: revision } : undefined;
  }

  const operationResults = computed(
    () => (ctx.payload.value as { operations?: { lastResults?: unknown[] } } | null)?.operations?.lastResults ?? [],
  );

  function settleCheckpoints() {
    const profileId = ctx.myActiveProfileId.value;
    if (!profileId || !operationResults.value.length) return;
    try {
      const journal = readPendingReviewCheckpoints(localStorage).filter(
        (entry) => entry.identity.profileId === profileId,
      );
      if (!journal.length) return;
      for (const raw of operationResults.value) {
        const parsed = operationFinishedSchema.safeParse(raw);
        if (!parsed.success) continue;
        const operation = parsed.data;
        if (operation.profileId !== profileId || operation.kind !== REVIEW_PR_ACTION_OPERATION_KIND) continue;
        const outcome = "result" in operation ? reviewPrActionOutcomeSchema.safeParse(operation.result) : undefined;
        const receipt = outcome?.success ? outcome.data.githubReviewReceipt : undefined;
        const pending =
          journal.find(
            (entry) =>
              receipt?.requestId === entry.requestId &&
              (!entry.operationId || entry.operationId === operation.operationId),
          ) ?? journal.find((entry) => entry.operationId === operation.operationId);
        if (!pending) continue;
        if (outcome?.success && receipt?.requestId === pending.requestId) {
          const { provider, prKey, action, status, snapshot } = outcome.data;
          const { connectionId, identity, checkpoint } = pending;
          if (
            provider === "github" &&
            prKey === pending.prKey &&
            action === "approve" &&
            status === "completed" &&
            snapshot?.connectionId === connectionId &&
            snapshot.source.sha === checkpoint.headSha &&
            snapshot.target.sha === checkpoint.baseSha &&
            receipt.accountId === identity.accountId &&
            receipt.commitSha === checkpoint.headSha
          ) {
            const key = reviewCheckpointStorageKey(prKey, connectionId, profileId, identity);
            // A late approval must never replace a checkpoint saved while the review was running.
            if (key && localStorage.getItem(key) === pending.previous) writeReviewCheckpoint(key, checkpoint);
          }
        }
        removePendingReviewCheckpoint(localStorage, pending.requestId);
      }
    } catch {
      rlog("warn", "[review-pr-action-approvals] could not recover the local review checkpoint", { profileId });
    }
  }

  watch([operationResults, ctx.myActiveProfileId], settleCheckpoints, { immediate: true });

  async function decide(proposal: ReviewPrActionProposal, approved: boolean, saveCheckpoint = false): Promise<void> {
    if (proposal.profileId !== ctx.myActiveProfileId.value) {
      throw new Error("This pull request approval belongs to another profile.");
    }
    if (!pendingProposals.value.some((item) => item.proposalId === proposal.proposalId)) {
      throw new Error("This pull request proposal is no longer pending. Review the latest proposal first.");
    }
    if (busyProposalIds.has(proposal.proposalId)) return;
    busyProposalIds.add(proposal.proposalId);
    try {
      const api = ctx.getApi();
      if (typeof api.confirmReviewPrAction !== "function") {
        throw new Error("Pull request approval is unavailable on this connection.");
      }
      const candidate = approved && saveCheckpoint ? captureCheckpoint(proposal) : undefined;
      if (approved && saveCheckpoint && !candidate) {
        throw new Error(
          "The verified review diff changed. Reopen Files, or untick Mark this revision reviewed locally and approve again.",
        );
      }
      const pending =
        candidate &&
        startPendingReviewCheckpoint(localStorage, {
          prKey: proposal.prKey,
          connectionId: proposal.snapshot.connectionId,
          checkpoint: { ...candidate.checkpoint, savedAt: Date.now() },
          identity: candidate.identity,
          previous: localStorage.getItem(candidate.key),
        });
      const accepted = await api.confirmReviewPrAction({
        proposalId: proposal.proposalId,
        approved,
        ...(pending && { includeReviewReceipt: true, reviewReceiptRequestId: pending.requestId }),
      });
      if (pending) {
        try {
          if (accepted.status === "started" && accepted.operationId) {
            attachReviewCheckpointOperation(localStorage, pending, accepted.operationId);
            settleCheckpoints();
          } else if (accepted.status === "expired" || accepted.status === "rejected") {
            removePendingReviewCheckpoint(localStorage, pending.requestId);
          }
        } catch {
          // The approval request was already sent. The journal can still use the receipt's request ID.
          rlog("warn", "[review-pr-action-approvals] could not update the local checkpoint journal", {
            proposalId: proposal.proposalId,
          });
        }
      }
      // The backend answers a lost approval with a status, not an error, and the
      // proposal then drops out of the payload together with its card (and any
      // inline error), so only a toast can tell the user the click did nothing.
      // A rejection that comes back "rejected" or "expired" did what was asked.
      if (approved && (accepted.status === "expired" || accepted.status === "rejected")) {
        useNotificationStore().showError(
          "Pull request action not approved",
          new Error(
            accepted.status === "expired"
              ? "This pull request action expired or the pull request changed. Ask the agent to prepare it again."
              : "This pull request action was already decided elsewhere or is no longer valid. Ask the agent to prepare it again if it is still needed.",
          ),
          { profileId: proposal.profileId },
        );
      }
    } catch (error) {
      rlog("error", "[review-pr-action-approvals] decision request failed", {
        proposalId: proposal.proposalId,
        approved,
        profileId: proposal.profileId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      busyProposalIds.delete(proposal.proposalId);
    }
  }

  function isBusy(proposalId: string): boolean {
    return busyProposalIds.has(proposalId);
  }

  return {
    pendingProposals,
    approve: (proposal: ReviewPrActionProposal, saveCheckpoint = false) => decide(proposal, true, saveCheckpoint),
    canSaveCheckpoint: (proposal: ReviewPrActionProposal) => Boolean(captureCheckpoint(proposal)),
    reject: (proposal: ReviewPrActionProposal) => decide(proposal, false),
    isBusy,
  };
}
