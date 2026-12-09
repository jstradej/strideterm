import { computed, nextTick, ref, shallowRef } from "vue";
import { describe, expect, it, vi } from "vitest";
import { reviewPrActionConfirmSchema } from "../../electron/backend/ipc-schemas.js";
import { reviewPrActionProposalSchema, type ReviewPrActionProposal } from "../../electron/shared/review-pr-actions.js";
import { readPendingReviewCheckpoints } from "../lib/pending-review-checkpoints.js";
import { reviewCheckpointStorageKey } from "../lib/github-review-checkpoint.js";
import { createReviewPrActionApprovals } from "./review-pr-action-approvals.js";

const showError = vi.hoisted(() => vi.fn());
vi.mock("./notifications.js", () => ({ useNotificationStore: () => ({ showError }) }));

function makeProposal(proposalId: string, profileId = "profile-a"): ReviewPrActionProposal {
  return reviewPrActionProposalSchema.parse({
    proposalId,
    profileId,
    workspaceId: "ws-a",
    provider: "azure-devops",
    prKey: "project/repo/17",
    action: "complete",
    options: { mergeMethod: "squash" },
    title: "Complete pull request",
    message: "Complete PR 17 after a fresh provider check.",
    snapshot: {
      provider: "azure-devops",
      prKey: "project/repo/17",
      connectionId: "connection-1",
      repository: "project/repo",
      number: 17,
      url: "https://dev.azure.com/org/project/_git/repo/pullrequest/17",
      title: "Fix deployment",
      state: "active",
      isDraft: false,
      autoMerge: false,
      source: { repository: "project/repo", branch: "fix/deploy", sha: "head-sha" },
      target: { repository: "project/repo", branch: "main", sha: "target-sha" },
      checks: { state: "success", total: 1, successful: 1, failed: 0, pending: 0, items: [] },
      mergeReadiness: { state: "ready" },
      review: { approvals: 2, changesRequested: 0, requiredApprovals: 2 },
      supportedActions: ["complete"],
    },
    expiresAt: "2999-10-22T12:00:00.000Z",
  });
}

function makeStore(initial: ReviewPrActionProposal[]) {
  const payload = shallowRef<unknown>({ reviewPrActions: { pending: initial } });
  const activeProfileId = ref<string | null>("profile-a");
  const confirmReviewPrAction = vi.fn().mockResolvedValue({ status: "accepted" });
  const store = createReviewPrActionApprovals({
    payload,
    myActiveProfileId: computed(() => activeProfileId.value),
    getApi: () => ({ confirmReviewPrAction }) as never,
  });
  return { store, payload, activeProfileId, confirmReviewPrAction };
}

describe("review PR action approvals", () => {
  it("recovers pending proposals from payloads but never executes from a payload or duplicate update", () => {
    const proposal = makeProposal("proposal-a");
    const { store, payload, confirmReviewPrAction } = makeStore([]);
    expect(store.pendingProposals.value).toEqual([]);

    payload.value = { reviewPrActions: { pending: [proposal] } };
    expect(store.pendingProposals.value).toEqual([proposal]);
    payload.value = { reviewPrActions: { pending: [proposal] } };
    expect(store.pendingProposals.value).toEqual([proposal]);
    expect(confirmReviewPrAction).not.toHaveBeenCalled();
  });

  it("only exposes the active profile and refuses a queued click after switching profiles", async () => {
    const own = makeProposal("proposal-a", "profile-a");
    const other = makeProposal("proposal-b", "profile-b");
    const { store, activeProfileId, confirmReviewPrAction } = makeStore([own, other]);
    expect(store.pendingProposals.value).toEqual([own]);

    activeProfileId.value = "profile-b";
    expect(store.pendingProposals.value).toEqual([other]);
    await expect(store.approve(own)).rejects.toThrow("another profile");
    expect(confirmReviewPrAction).not.toHaveBeenCalled();
  });

  it("requires a new click when the payload replaces a stale proposal with a new id", async () => {
    const stale = makeProposal("proposal-old");
    const fresh = makeProposal("proposal-fresh");
    const { store, payload, confirmReviewPrAction } = makeStore([stale]);

    payload.value = { reviewPrActions: { pending: [fresh] } };
    await expect(store.approve(stale)).rejects.toThrow("no longer pending");
    expect(confirmReviewPrAction).not.toHaveBeenCalled();

    await store.approve(fresh);
    expect(confirmReviewPrAction).toHaveBeenCalledTimes(1);
    expect(reviewPrActionConfirmSchema.safeParse(confirmReviewPrAction.mock.calls[0]?.[0])).toMatchObject({
      success: true,
      data: { proposalId: "proposal-fresh", approved: true },
    });
  });

  it("sends explicit rejection through the same confirmation transport method", async () => {
    const proposal = makeProposal("proposal-a");
    const { store, confirmReviewPrAction } = makeStore([proposal]);
    await store.reject(proposal);
    expect(reviewPrActionConfirmSchema.safeParse(confirmReviewPrAction.mock.calls[0]?.[0])).toMatchObject({
      success: true,
      data: { proposalId: "proposal-a", approved: false },
    });
  });

  it.each([
    ["expired", /expired or the pull request changed.*prepare it again/],
    ["rejected", /already decided elsewhere/],
  ])("tells the user when an approval comes back %s instead of dropping it silently", async (status, message) => {
    showError.mockClear();
    const proposal = makeProposal("proposal-a");
    const { store, confirmReviewPrAction } = makeStore([proposal]);
    confirmReviewPrAction.mockResolvedValueOnce({ status });
    await store.approve(proposal);
    expect(showError).toHaveBeenCalledExactlyOnceWith(
      "Pull request action not approved",
      expect.objectContaining({ message: expect.stringMatching(message) }),
      { profileId: "profile-a" },
    );
    expect(store.isBusy("proposal-a")).toBe(false);
  });

  it.each(["rejected", "expired"])("a rejection that comes back %s raises no error", async (status) => {
    showError.mockClear();
    const proposal = makeProposal("proposal-a");
    const { store, confirmReviewPrAction } = makeStore([proposal]);
    confirmReviewPrAction.mockResolvedValueOnce({ status });
    await store.reject(proposal);
    expect(showError).not.toHaveBeenCalled();
  });

  it("a started approval raises no error", async () => {
    showError.mockClear();
    const proposal = makeProposal("proposal-a");
    const { store, confirmReviewPrAction } = makeStore([proposal]);
    confirmReviewPrAction.mockResolvedValueOnce({ status: "started", operationId: "op-1" });
    await store.approve(proposal);
    expect(showError).not.toHaveBeenCalled();
  });

  it("hides expired proposals recovered from an older payload", () => {
    const expired = reviewPrActionProposalSchema.parse({
      ...makeProposal("expired"),
      expiresAt: "2000-01-01T00:00:00.000Z",
    });
    const { store, confirmReviewPrAction } = makeStore([expired]);
    expect(store.pendingProposals.value).toEqual([]);
    expect(confirmReviewPrAction).not.toHaveBeenCalled();
  });

  it("does not send duplicate decisions while the first transport call is pending", async () => {
    const proposal = makeProposal("proposal-a");
    let release: (_value: unknown) => void = () => {};
    const pendingCall = new Promise((resolve) => (release = resolve));
    const confirmReviewPrAction = vi.fn(() => pendingCall);
    const store = createReviewPrActionApprovals({
      payload: shallowRef<unknown>({ reviewPrActions: { pending: [proposal] } }),
      myActiveProfileId: ref<string | null>("profile-a"),
      getApi: () => ({ confirmReviewPrAction }) as never,
    });

    const first = store.approve(proposal);
    await store.approve(proposal);
    expect(confirmReviewPrAction).toHaveBeenCalledTimes(1);
    release({ status: "accepted" });
    await first;
  });
});

function setupCheckpointApproval() {
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const original = makeProposal("checkpoint-proposal");
  const proposal = reviewPrActionProposalSchema.parse({
    ...original,
    provider: "github",
    action: "approve",
    snapshot: {
      ...original.snapshot,
      provider: "github",
      source: { ...original.snapshot.source, sha: headSha },
      target: { ...original.snapshot.target, sha: baseSha },
      supportedActions: ["approve"],
    },
  });
  const revision = {
    headSha,
    baseSha,
    profileId: proposal.profileId,
    accountId: "7",
    repositoryId: "501",
    apiOrigin: "https://api.github.com",
  };
  const key = reviewCheckpointStorageKey(proposal.prKey, proposal.snapshot.connectionId, proposal.profileId, revision)!;
  localStorage.clear();
  const payload = shallowRef<unknown>({ reviewPrActions: { pending: [proposal] } });
  const confirmReviewPrAction = vi.fn().mockResolvedValue({ status: "started", operationId: "op-checkpoint" });
  const store = createReviewPrActionApprovals({
    payload,
    myActiveProfileId: ref(proposal.profileId),
    getApi: () => ({ confirmReviewPrAction }) as never,
    getGitHubPrDetail: () => ({
      connectionId: proposal.snapshot.connectionId,
      githubCheckpointComplete: true,
      githubDiffRevision: revision,
      changedFiles: [{ path: "verified.ts", reviewFileFingerprint: "c".repeat(64) }],
    }),
  });
  function result(overrides: Record<string, unknown> = {}) {
    const { githubReviewReceipt: overriddenReceipt, ...remaining } = overrides;
    const requestId = confirmReviewPrAction.mock.calls[0]?.[0]?.reviewReceiptRequestId;
    return {
      operationId: "op-checkpoint",
      kind: "review-pr-action",
      profileId: proposal.profileId,
      finishedAt: new Date().toISOString(),
      result: {
        provider: "github",
        prKey: proposal.prKey,
        action: "approve",
        status: "completed",
        message: "Approved",
        snapshot: proposal.snapshot,
        githubReviewReceipt: {
          requestId,
          accountId: "7",
          commitSha: headSha,
          ...(overriddenReceipt as object | undefined),
        },
        ...remaining,
      },
    };
  }
  return { proposal, revision, key, payload, confirmReviewPrAction, store, result };
}

it("saves the captured checkpoint only after the provider confirms the same account and revision", async () => {
  const { proposal, revision, key, payload, confirmReviewPrAction, store, result } = setupCheckpointApproval();
  expect(store.canSaveCheckpoint(proposal)).toBe(true);
  await store.approve(proposal, true);
  expect(confirmReviewPrAction).toHaveBeenCalledExactlyOnceWith({
    proposalId: proposal.proposalId,
    approved: true,
    includeReviewReceipt: true,
    reviewReceiptRequestId: expect.any(String),
  });
  expect(localStorage.getItem(key)).toBeNull();

  payload.value = { operations: { lastResults: [result()] } };
  await nextTick();
  expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toMatchObject({
    headSha: revision.headSha,
    baseSha: revision.baseSha,
    files: [{ path: "verified.ts" }],
  });
  localStorage.removeItem(key);
});

it.each(["accepted", "account", "commit", "base", "unselected", "newer"])(
  "preserves the checkpoint on %s",
  async (scenario) => {
    const { proposal, revision, key, payload, store, result } = setupCheckpointApproval();
    await store.approve(proposal, scenario !== "unselected");
    if (scenario === "newer") localStorage.setItem(key, "saved while review was running");
    const overrides = {
      accepted: { status: "accepted" },
      account: { githubReviewReceipt: { accountId: "8", commitSha: revision.headSha } },
      commit: { githubReviewReceipt: { accountId: "7", commitSha: "d".repeat(40) } },
      base: { snapshot: { ...proposal.snapshot, target: { ...proposal.snapshot.target, sha: "d".repeat(40) } } },
    };
    payload.value = { operations: { lastResults: [result(overrides[scenario as keyof typeof overrides])] } };
    await nextTick();
    expect(localStorage.getItem(key)).toBe(scenario === "newer" ? "saved while review was running" : null);
    localStorage.removeItem(key);
  },
);

it("uses the stored operation result if it arrives before the confirmation response", async () => {
  const { proposal, key, payload, confirmReviewPrAction, store, result } = setupCheckpointApproval();
  confirmReviewPrAction.mockImplementationOnce(async () => {
    payload.value = { operations: { lastResults: [result()] } };
    await nextTick();
    expect(localStorage.getItem(key)).not.toBeNull();
    expect(readPendingReviewCheckpoints(localStorage)).toHaveLength(0);
    return { status: "started", operationId: "op-checkpoint" };
  });
  await store.approve(proposal, true);
  expect(readPendingReviewCheckpoints(localStorage)).toHaveLength(0);
  expect(localStorage.getItem(key)).not.toBeNull();
  localStorage.removeItem(key);
});

it("recovers a verified checkpoint after reload even when the confirmation response was lost", async () => {
  const { proposal, key, payload, confirmReviewPrAction, store, result } = setupCheckpointApproval();
  confirmReviewPrAction.mockRejectedValueOnce(new Error("Connection reset"));
  await expect(store.approve(proposal, true)).rejects.toThrow("Connection reset");
  const pending = readPendingReviewCheckpoints(localStorage);
  expect(pending).toMatchObject([{ prKey: proposal.prKey }]);
  expect(pending[0]?.operationId).toBeUndefined();
  expect(localStorage.getItem(key)).toBeNull();
  const afterRestartConfirm = vi.fn();
  const activeProfile = ref<string | null>("profile-b");
  const afterRestart = shallowRef({ operations: { lastResults: [result()] } });
  createReviewPrActionApprovals({
    payload: afterRestart,
    myActiveProfileId: activeProfile,
    getApi: () => ({ confirmReviewPrAction: afterRestartConfirm }) as never,
  });
  expect(localStorage.getItem(key)).toBeNull();
  activeProfile.value = proposal.profileId;
  await nextTick();
  expect(localStorage.getItem(key)).not.toBeNull();
  expect(readPendingReviewCheckpoints(localStorage)).toHaveLength(0);
  expect(afterRestartConfirm).not.toHaveBeenCalled();
  expect(confirmReviewPrAction).toHaveBeenCalledOnce();
  payload.value = { operations: { lastResults: [] } };
});

it("does not recover a receipt from a different confirmation of the same approval", async () => {
  const { proposal, key, payload, confirmReviewPrAction, store, result } = setupCheckpointApproval();
  confirmReviewPrAction.mockRejectedValueOnce(new Error("Connection reset"));
  await expect(store.approve(proposal, true)).rejects.toThrow("Connection reset");
  payload.value = {
    operations: {
      lastResults: [
        result({
          githubReviewReceipt: { requestId: "2cbe0a91-31cc-4752-bbf5-f04de7bdb5be" },
        }),
      ],
    },
  };
  await nextTick();
  expect(localStorage.getItem(key)).toBeNull();
  expect(readPendingReviewCheckpoints(localStorage)).toHaveLength(1);
  localStorage.clear();
});

it("removes a failed approval from the journal after reload", async () => {
  const { proposal, key, store } = setupCheckpointApproval();
  await store.approve(proposal, true);
  expect(readPendingReviewCheckpoints(localStorage)).toMatchObject([{ operationId: "op-checkpoint" }]);
  const confirmReviewPrAction = vi.fn();
  createReviewPrActionApprovals({
    payload: shallowRef({
      operations: {
        lastResults: [
          {
            operationId: "op-checkpoint",
            kind: "review-pr-action",
            profileId: proposal.profileId,
            finishedAt: new Date().toISOString(),
            error: { code: "interrupted", message: "Restarted during approval" },
          },
        ],
      },
    }),
    myActiveProfileId: ref(proposal.profileId),
    getApi: () => ({ confirmReviewPrAction }) as never,
  });
  expect(confirmReviewPrAction).not.toHaveBeenCalled();
  expect(localStorage.getItem(key)).toBeNull();
  expect(readPendingReviewCheckpoints(localStorage)).toHaveLength(0);
});
