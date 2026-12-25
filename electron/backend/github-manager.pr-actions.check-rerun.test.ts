import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAzureReviewStore } from "./azure-review-store.js";
import { describe, expect, test, vi } from "vitest";
import { GitHubHttpError } from "./github-api.js";
import { GitHubManager, createPullRequestKey } from "./github-manager.js";
import { createManager, connection } from "../../test/helpers/github-manager.pr-actions-harness.js";

describe("GitHub manager entry points refuse a GitLab prKey", () => {
  const GITLAB_KEY = "gl-conn:42:7";
  test.each([
    ["comment", (m: GitHubManager) => m.addPullRequestComment({ prKey: GITLAB_KEY, body: "x" })],
    ["review", (m: GitHubManager) => m.submitPullRequestReview({ prKey: GITLAB_KEY, event: "APPROVE" } as never)],
    ["rerun", (m: GitHubManager) => m.rerunCheck(GITLAB_KEY, {} as never)],
    ["detail", (m: GitHubManager) => m.ensurePullRequestDetail(GITLAB_KEY)],
    ["action snapshot", (m: GitHubManager) => m.getPullRequestActionSnapshot(GITLAB_KEY, { fresh: true })],
    [
      "action",
      (m: GitHubManager) =>
        m.executePullRequestAction({ prKey: GITLAB_KEY, action: "approve", expectedSnapshot: {} } as never),
    ],
    ["open", (m: GitHubManager) => m.openReviewWorkspace({ prKey: GITLAB_KEY } as never)],
  ])("%s", async (_name, call) => {
    const { manager } = createManager();
    await expect(call(manager)).rejects.toThrow("Tento klient nezná GitLab, aktualizuj ho");
  });
});

test("uses a GitHub check suite only when GitHub links it to the current PR head", async ({ onTestFinished }) => {
  const temp = await mkdtemp(join(tmpdir(), "strideterm-check-rerun-"));
  onTestFinished(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, "review.json");
  const { manager, prKey, setCheckRuns, setPr, getPullRequest } = createManager();
  manager.reviewStore = (await createAzureReviewStore(file)) as unknown as typeof manager.reviewStore;
  manager.setSnapshot({
    ...manager.getSnapshot(),
    pullRequests: {
      [prKey]: {
        prKey,
        connectionId: connection.id,
        repository: { owner: "acme", name: "web" },
        pullRequest: {
          number: 42,
          headSha: "head-1",
          targetCommitId: "base-1",
          nodeId: "node-42",
          sourceRefName: "feature",
          targetRefName: "refs/heads/main",
        },
      },
    },
  } as unknown as never);
  const rerun = vi.fn().mockResolvedValue(null);
  manager.api.rerunCheckSuite = rerun;
  manager.ensurePullRequestDetail = vi.fn().mockResolvedValue({});
  setCheckRuns([{ id: 8, head_sha: "head-1", check_suite: { id: 98 } }]);

  await expect(
    manager.rerunCheck(prKey, {
      id: "check:8",
      kind: "check",
      checkSuiteId: 98,
      expectedHeadSha: "previous-head",
    }),
  ).rejects.toThrow("The confirmed revision changed");
  await expect(
    manager.rerunCheck(prKey, {
      id: "check:8",
      kind: "check",
      checkSuiteId: 98,
      expectedHeadSha: "head-1",
      expectedBaseSha: "previous-base",
    }),
  ).rejects.toThrow("The confirmed base revision changed");

  await expect(
    manager.rerunCheck(prKey, {
      id: "check:8",
      kind: "check",
      checkSuiteId: 98,
      expectedPullRequestNodeId: "another-node",
    }),
  ).rejects.toThrow("The confirmed pull request identity changed");
  expect(rerun).not.toHaveBeenCalled();

  const originalRepositorySnapshot = manager.getSnapshot();
  const originalPrSummary = originalRepositorySnapshot.pullRequests[prKey];
  manager.setSnapshot({
    ...originalRepositorySnapshot,
    pullRequests: {
      ...originalRepositorySnapshot.pullRequests,
      [prKey]: { ...originalPrSummary, repository: { owner: "acme", name: "web", id: "501" } },
    },
  });
  const originalPr = await getPullRequest();
  const replacedBaseRepository = { ...originalPr.base.repo, id: 502 };
  getPullRequest.mockResolvedValueOnce({ ...originalPr, base: { ...originalPr.base, repo: replacedBaseRepository } });
  await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).rejects.toThrow(
    "The confirmed GitHub repository changed",
  );
  await expect(manager.getCheckDetail(prKey, 8, "head-1", false)).rejects.toThrow(
    "The pull request or GitHub connection changed",
  );
  await expect(manager.getPullRequestActionSnapshot(prKey, { fresh: true })).rejects.toThrow(
    "The GitHub repository identity changed",
  );
  expect(rerun).not.toHaveBeenCalled();
  manager.setSnapshot(originalRepositorySnapshot);

  manager.setSnapshot({
    ...originalRepositorySnapshot,
    pullRequests: {
      ...originalRepositorySnapshot.pullRequests,
      [prKey]: { ...originalPrSummary, sourceRepository: { id: "501", fullName: "fork/web" } },
    },
  });
  const replacedFork = { id: 502, full_name: "fork/web" };
  getPullRequest.mockResolvedValueOnce({ ...originalPr, head: { ...originalPr.head, repo: replacedFork } });
  await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).rejects.toThrow(
    "The pull request source changed",
  );
  await expect(manager.getPullRequestActionSnapshot(prKey, { fresh: true })).rejects.toThrow(
    "The GitHub source repository identity changed",
  );
  await expect(manager.getCheckDetail(prKey, 8, "head-1", false)).rejects.toThrow(
    "The pull request or GitHub connection changed",
  );
  expect(rerun).not.toHaveBeenCalled();
  manager.setSnapshot(originalRepositorySnapshot);

  const verifiedRun = { id: 8, head_sha: "head-1", check_suite: { id: 98 } };
  for (const conflict of [
    { ...verifiedRun, head_sha: "other-head" },
    { ...verifiedRun, check_suite: { id: 99 } },
    { ...verifiedRun, check_suite: { id: 98, head_sha: "other-head" } },
  ]) {
    setCheckRuns([verifiedRun, conflict]);
    await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).rejects.toThrow(
      "could not be verified",
    );
    expect(rerun).not.toHaveBeenCalled();
  }
  for (const invalidSuite of ["098", 0, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(
      manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: invalidSuite }),
    ).rejects.toThrow("Refresh the GitHub pull request");
  }
  const inexactRunId = Number.MAX_SAFE_INTEGER + 1;
  setCheckRuns([{ ...verifiedRun, id: inexactRunId }]);
  await expect(
    manager.rerunCheck(prKey, {
      id: `check:${inexactRunId}`,
      kind: "check",
      checkSuiteId: 98,
    }),
  ).rejects.toThrow("could not be verified");
  expect(rerun).not.toHaveBeenCalled();
  setCheckRuns([verifiedRun, verifiedRun]);
  await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).rejects.toThrow(
    "could not be verified",
  );
  expect(rerun).not.toHaveBeenCalled();
  setPr({ node_id: "replacement" });
  await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).rejects.toThrow(
    "GitHub did not return this pull request.",
  );
  expect(rerun).not.toHaveBeenCalled();
  setPr({ node_id: "node-42" });
  setCheckRuns([verifiedRun]);

  await manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 });
  expect(rerun).toHaveBeenCalledWith(
    expect.objectContaining({ id: connection.id }),
    "token",
    "acme",
    "web",
    "98",
    expect.any(AbortSignal),
  );

  let release!: () => void;
  rerun.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const pending = manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 });
  await vi.waitFor(() => expect(rerun).toHaveBeenCalledTimes(2));
  await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).rejects.toThrow(
    "already in progress",
  );
  const renamedPrKey = createPullRequestKey(connection.id, "acme", "renamed", 42);
  manager.seedPullRequestSummary(renamedPrKey, {
    connectionId: connection.id,
    repository: { owner: "acme", name: "renamed" },
    pullRequest: { number: 42, nodeId: "node-42", headSha: "head-1" },
  });
  await expect(manager.rerunCheck(renamedPrKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).rejects.toThrow(
    "already in progress",
  );
  expect(rerun).toHaveBeenCalledTimes(2);
  release();
  await pending;

  const warn = vi.spyOn(manager.log, "warn").mockImplementation(() => {});
  manager.ensurePullRequestDetail = vi.fn().mockRejectedValue(new Error("refresh failed"));
  await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).resolves.toMatchObject({
    prKey,
  });
  expect(rerun).toHaveBeenCalledTimes(3);
  await vi.waitFor(() =>
    expect(warn).toHaveBeenCalledWith("GitHub accepted the check rerun but the follow-up refresh failed", {
      prKey,
      err: "refresh failed",
    }),
  );
  warn.mockRestore();

  // The follow-up refresh is background work: the rerun answers without waiting for it.
  const neverSettles = vi.fn(() => new Promise<Record<string, unknown>>(() => {}));
  manager.ensurePullRequestDetail = neverSettles;
  await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).resolves.toMatchObject({
    prKey,
  });
  expect(neverSettles).toHaveBeenCalledWith(prKey, { force: true });
  expect(rerun).toHaveBeenCalledTimes(4);

  (manager.api.listCheckRuns as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
    setPr({ head: { sha: "new-head", ref: "feature", repo: { full_name: "fork/web" } } });
    return [{ id: 8, head_sha: "head-1", check_suite: { id: 98 } }];
  });
  await expect(manager.rerunCheck(prKey, { id: "check:8", kind: "check", checkSuiteId: 98 })).rejects.toThrow(
    "The pull request head changed",
  );
  expect(rerun).toHaveBeenCalledTimes(4);

  setPr({ head: { sha: "head-1", ref: "feature", repo: { id: 21, full_name: "fork/web" } } });
  const check = { id: "check:8", kind: "check", checkSuiteId: 98 };
  await expect(manager.rerunCheck(prKey, check, "another-profile")).rejects.toThrow("Cross-profile refused");
  await expect(manager.rerunCheck(prKey, { ...check, expectedConnectionId: "another-account" })).rejects.toThrow(
    "The GitHub connection changed",
  );
  await expect(
    manager.rerunCheck(prKey, { ...check, expectedConnectionRevision: Number.MAX_SAFE_INTEGER }),
  ).rejects.toThrow("The GitHub connection changed");
  expect(rerun).toHaveBeenCalledTimes(4);
  const { base } = await getPullRequest();
  setPr({ base: { ...base, ref: "retargeted" } });
  await expect(manager.rerunCheck(prKey, check)).rejects.toThrow("The pull request base changed");
  expect(rerun).toHaveBeenCalledTimes(4);
  setPr({ base: { ...base, sha: "stale-base" } });
  await expect(manager.rerunCheck(prKey, check)).rejects.toThrow("The pull request base changed");
  expect(rerun).toHaveBeenCalledTimes(4);
  setPr({ base });
  for (const change of [{ sha: "other-base" }, { ref: "release" }]) {
    (manager.api.listCheckRuns as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      setPr({ base: { ...base, ...change } });
      return [{ id: 8, head_sha: "head-1", check_suite: { id: 98 } }];
    });
    await expect(manager.rerunCheck(prKey, check)).rejects.toThrow("The pull request base changed");
    expect(rerun).toHaveBeenCalledTimes(4);
    setPr({ base });
  }
  const { head } = await getPullRequest();
  for (const change of [
    { ref: "other-feature" },
    { repo: { id: 21, full_name: "other/web" } },
    { repo: { id: 22, full_name: "fork/web" } },
  ]) {
    (manager.api.listCheckRuns as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      setPr({ head: { ...head, ...change } });
      return [{ id: 8, head_sha: "head-1", check_suite: { id: 98 } }];
    });
    await expect(manager.rerunCheck(prKey, check)).rejects.toThrow("The pull request source changed");
    expect(rerun).toHaveBeenCalledTimes(4);
    setPr({ head });
  }
  (manager.api.listCheckRuns as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
    setPr({ number: 43 });
    return [{ id: 8, head_sha: "head-1", check_suite: { id: 98 } }];
  });
  await expect(manager.rerunCheck(prKey, check)).rejects.toThrow("GitHub did not return this pull request.");
  setPr({ number: 42 });
  const original = manager.getSnapshot();
  (manager.api.listCheckRuns as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
    manager.setSnapshot({
      ...original,
      connections: [{ ...connection, repositoryFilters: ["acme/other"] }],
    });
    return [{ id: 8, head_sha: "head-1", check_suite: { id: 98 } }];
  });
  await expect(manager.rerunCheck(prKey, check)).rejects.toThrow("The GitHub connection changed");
  expect(rerun).toHaveBeenCalledTimes(4);
  manager.setSnapshot(original);

  const reboundCheck = { ...check, requestId: "c180c707-1744-481e-9383-1d946a348919" };
  const writeReboundReceipt = manager.reviewStore.recordGitHubCheckRerun;
  const reboundReceiptSpy = vi
    .spyOn(manager.reviewStore, "recordGitHubCheckRerun")
    .mockImplementationOnce(async (id, value) => {
      await writeReboundReceipt(id, value);
      setCheckRuns([{ id: 8, head_sha: "head-1", check_suite: { id: 99 } }]);
    });
  await expect(manager.rerunCheck(prKey, reboundCheck)).rejects.toThrow("could not be verified");
  expect(manager.reviewStore.getGitHubCheckRerun(reboundCheck.requestId)).toMatchObject({ status: "rejected" });
  expect(rerun).toHaveBeenCalledTimes(4);
  reboundReceiptSpy.mockRestore();
  setCheckRuns([{ id: 8, head_sha: "head-1", check_suite: { id: 98 } }]);

  const staleCheck = { ...check, requestId: "5287e9bc-f212-4126-b449-f9fb38adc12c" };
  const writeReceipt = manager.reviewStore.recordGitHubCheckRerun;
  const receiptSpy = vi
    .spyOn(manager.reviewStore, "recordGitHubCheckRerun")
    .mockImplementationOnce(async (id, value) => {
      await writeReceipt(id, value);
      setPr({ head: { sha: "new-head", ref: "feature", repo: { full_name: "fork/web" } } });
    });
  await expect(manager.rerunCheck(prKey, staleCheck)).rejects.toThrow("The pull request head changed");
  expect(rerun).toHaveBeenCalledTimes(4);
  receiptSpy.mockRestore();
  manager.reviewStore = (await createAzureReviewStore(file)) as unknown as typeof manager.reviewStore;
  expect(manager.reviewStore.getGitHubCheckRerun(staleCheck.requestId)).toMatchObject({ status: "rejected" });
  setPr({ head: { sha: "head-1", ref: "feature", repo: { full_name: "fork/web" } } });

  const replacedPr = { ...check, requestId: "8a886995-5630-4c12-97e8-a3ff3ce2bc24" };
  setPr({ id: 700 });
  const persistReplacement = manager.reviewStore.recordGitHubCheckRerun;
  const replacementSpy = vi
    .spyOn(manager.reviewStore, "recordGitHubCheckRerun")
    .mockImplementationOnce(async (id, value) => {
      await persistReplacement(id, value);
      setPr({ id: 701 });
    });
  await expect(manager.rerunCheck(prKey, replacedPr)).rejects.toThrow("The GitHub pull request identity changed");
  expect(manager.reviewStore.getGitHubCheckRerun(replacedPr.requestId)).toMatchObject({ status: "rejected" });
  expect(rerun).toHaveBeenCalledTimes(4);
  replacementSpy.mockRestore();

  const snapshotBeforeWrite = manager.getSnapshot();
  for (const { requestId, revision, message } of [
    {
      requestId: "2f78bb24-b17b-4cea-bdb4-11c68db52a41",
      revision: { restId: 702 },
      message: "The GitHub pull request identity changed",
    },
    {
      requestId: "4f78bb24-b17b-4cea-bdb4-11c68db52a41",
      revision: { targetCommitId: "updated-base" },
      message: "The pull request base changed",
    },
  ]) {
    const snapshotSpy = vi
      .spyOn(manager.reviewStore, "recordGitHubCheckRerun")
      .mockImplementationOnce(async (id, value) => {
        await persistReplacement(id, value);
        const summary = snapshotBeforeWrite.pullRequests[prKey];
        manager.setSnapshot({
          ...snapshotBeforeWrite,
          pullRequests: {
            ...snapshotBeforeWrite.pullRequests,
            [prKey]: { ...summary, pullRequest: { ...(summary.pullRequest as Record<string, unknown>), ...revision } },
          },
        });
      });
    try {
      await expect(manager.rerunCheck(prKey, { ...check, requestId })).rejects.toThrow(message);
      expect(manager.reviewStore.getGitHubCheckRerun(requestId)).toMatchObject({ status: "rejected" });
      expect(rerun).toHaveBeenCalledTimes(4);
    } finally {
      snapshotSpy.mockRestore();
      manager.setSnapshot(snapshotBeforeWrite);
    }
  }

  const acceptedCheck = { ...check, requestId: "8c930d75-9b76-4044-9ac9-11465a3ef442" };
  await manager.rerunCheck(prKey, acceptedCheck);
  manager.reviewStore = (await createAzureReviewStore(file)) as unknown as typeof manager.reviewStore;
  await manager.rerunCheck(prKey, acceptedCheck);
  expect(rerun).toHaveBeenCalledTimes(5);
  await expect(manager.rerunCheck(prKey, { ...acceptedCheck, checkSuiteId: 99 })).rejects.toThrow("different target");
  const originalSummary = manager.getSnapshot();
  const acceptedSummary = originalSummary.pullRequests[prKey];
  manager.setSnapshot({
    ...originalSummary,
    pullRequests: {
      ...originalSummary.pullRequests,
      [prKey]: {
        ...acceptedSummary,
        pullRequest: { ...(acceptedSummary.pullRequest as Record<string, unknown>), nodeId: "replacement-node" },
      },
    },
  });
  await expect(manager.rerunCheck(prKey, acceptedCheck)).rejects.toThrow("different target");
  expect(rerun).toHaveBeenCalledTimes(5);
  manager.setSnapshot(originalSummary);

  const current = manager.getSnapshot();
  const summary = current.pullRequests[prKey];
  manager.setSnapshot({
    ...current,
    pullRequests: {
      ...current.pullRequests,
      [prKey]: { ...summary, pullRequest: { ...(summary.pullRequest as Record<string, unknown>), restId: 701 } },
    },
  });
  const pendingCheck = { ...check, requestId: "bf5130b1-a951-4738-bee0-57c4cf74f03c" };
  const transportError = new Error("Connection reset after sending POST");
  rerun.mockRejectedValueOnce(transportError);
  await expect(manager.rerunCheck(prKey, pendingCheck)).rejects.toMatchObject({
    message: expect.stringContaining("GitHub did not confirm the rerun"),
    cause: transportError,
  });
  manager.reviewStore = (await createAzureReviewStore(file)) as unknown as typeof manager.reviewStore;
  await expect(manager.rerunCheck(prKey, pendingCheck)).rejects.toThrow("GitHub did not confirm the rerun");
  await expect(manager.rerunCheck(prKey, check)).rejects.toThrow("GitHub did not confirm the rerun");
  await expect(manager.rerunCheck(renamedPrKey, check)).rejects.toThrow("GitHub did not confirm the rerun");
  const restOnlyPrKey = createPullRequestKey(connection.id, "acme", "rest-only", 42);
  manager.seedPullRequestSummary(restOnlyPrKey, {
    connectionId: connection.id,
    repository: { owner: "acme", name: "rest-only" },
    pullRequest: { number: 42, restId: 701, headSha: "head-1" },
  });
  await expect(manager.rerunCheck(restOnlyPrKey, check)).rejects.toThrow("GitHub did not confirm the rerun");
  setCheckRuns([{ id: 9, head_sha: "head-1", check_suite: { id: 98 } }]);
  await expect(manager.rerunCheck(prKey, { ...check, id: "check:9" })).rejects.toThrow(
    "GitHub did not confirm the rerun",
  );
  setCheckRuns([{ id: 8, head_sha: "head-1", check_suite: { id: 98 } }]);
  expect(rerun).toHaveBeenCalledTimes(6);

  const denied = new GitHubHttpError(new Response(null, { status: 401 }), "Bad credentials");
  const recordFailure = vi.spyOn(manager, "recordAuthenticationFailure").mockResolvedValue(undefined);
  rerun.mockRejectedValueOnce(denied);
  await expect(manager.rerunCheck(prKey, { ...check, verifiedPriorRerun: true })).rejects.toBe(denied);
  expect(recordFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: connection.id }), denied);
  expect(rerun).toHaveBeenCalledTimes(7);

  manager.reviewStore = (await createAzureReviewStore(file)) as unknown as typeof manager.reviewStore;
  const changedConnectionCheck = { ...check, requestId: "7b7ef094-0198-4ea6-9aa4-cfd99a44a402" };
  await expect(manager.rerunCheck(prKey, changedConnectionCheck)).rejects.toThrow("GitHub did not confirm the rerun");
  expect(rerun).toHaveBeenCalledTimes(7);
  const refresh = vi.fn().mockResolvedValue({});
  manager.ensurePullRequestDetail = refresh;
  rerun.mockImplementationOnce(async () => {
    manager.setSnapshot({ ...original, connections: [{ ...connection, hostUrl: "https://ghe.example" }] });
  });
  await expect(manager.rerunCheck(prKey, { ...changedConnectionCheck, verifiedPriorRerun: true })).resolves.toEqual({
    prKey,
  });
  expect(manager.reviewStore.getGitHubCheckRerun(changedConnectionCheck.requestId)).toMatchObject({
    status: "accepted",
  });
  expect(refresh).not.toHaveBeenCalled();

  manager.setSnapshot(original);
  manager.reviewStore = (await createAzureReviewStore(file)) as unknown as typeof manager.reviewStore;
  const nextCheck = { ...check, requestId: "a0b7a89d-7fb7-447e-9af7-4e928f3a5f57" };
  await manager.rerunCheck(prKey, nextCheck);
  expect(rerun).toHaveBeenCalledTimes(9);
  expect(manager.reviewStore.getGitHubCheckRerun(nextCheck.requestId)).toMatchObject({ status: "accepted" });
  await expect(manager.rerunCheck(prKey, pendingCheck)).rejects.toThrow("GitHub did not confirm the rerun");
  expect(rerun).toHaveBeenCalledTimes(9);
});

test("refuses a stale token before starting authenticated write preparation", async () => {
  const { manager } = createManager();
  const prepare = vi.fn().mockResolvedValue("prepared");
  await expect(manager["withAuthenticatedWrite"](connection, "stale-token", prepare)).rejects.toThrow(
    "The GitHub connection changed while preparing the write.",
  );
  expect(prepare).not.toHaveBeenCalled();
  await expect(manager["withAuthenticatedWrite"](connection, "token", prepare)).resolves.toBe("prepared");
  expect(prepare).toHaveBeenCalledOnce();
});

test("loads bounded check results for the verified workspace pull request head", async () => {
  const { manager, setPr } = createManager();
  const sha = "a".repeat(40);
  setPr({ head: { sha, ref: "feature", repo: { full_name: "fork/web" } } });
  const readChecks = vi
    .fn()
    .mockResolvedValueOnce({
      checkRuns: [
        { id: 1, conclusion: "success" },
        { id: 2, status: "in_progress" },
      ],
      combinedStatus: { statuses: [{ id: 3, state: "failure" }] },
    })
    .mockResolvedValueOnce(null);
  manager.api.getFollowedCheckInputs = readChecks;
  const reference = "https://github.com/acme/web/pull/42";
  await expect(manager.inspectWorkspacePullRequest(connection, "token", reference)).resolves.toMatchObject({
    sourceRepository: "fork/web",
    sourceBranch: "feature",
    targetBranch: "main",
    checks: { passed: 1, failed: 1, pending: 1, incomplete: false },
  });
  expect(readChecks).toHaveBeenLastCalledWith(connection, "token", "acme", "web", sha, expect.any(AbortSignal));
  expect(manager.api.listReviews).not.toHaveBeenCalled();
  await expect(manager.inspectWorkspacePullRequest(connection, "token", reference)).resolves.toMatchObject({
    checks: { passed: 0, failed: 0, pending: 0, incomplete: true },
  });
  readChecks.mockImplementationOnce(async () => {
    setPr({ head: { sha: "b".repeat(40), ref: "feature", repo: { full_name: "fork/web" } } });
    return null;
  });
  await expect(manager.inspectWorkspacePullRequest(connection, "token", reference)).rejects.toThrow(
    "pull request changed while loading its checks",
  );
  readChecks.mockImplementationOnce(async () => {
    setPr({ head: { sha: "b".repeat(40), ref: "replacement", repo: { full_name: "fork/web" } } });
    return null;
  });
  await expect(manager.inspectWorkspacePullRequest(connection, "token", reference)).rejects.toThrow(
    "pull request changed while loading its checks",
  );
  readChecks.mockImplementationOnce(async () => {
    setPr({ id: 701 });
    return null;
  });
  await expect(manager.inspectWorkspacePullRequest(connection, "token", reference)).rejects.toThrow(
    "pull request changed while loading its checks",
  );
  setPr({ number: 43 });
  await expect(manager.inspectWorkspacePullRequest(connection, "token", reference)).rejects.toThrow("did not return");
  expect(readChecks).toHaveBeenCalledTimes(5);
});

test("reads a PR outside the inbox by explicit repository or matching GitHub URL", async () => {
  const { manager, prKey, setPr, getPullRequest } = createManager({ tracked: true });
  setPr({
    base: { sha: "base-1", ref: "main", repo: { full_name: "acme/web", name: "web", owner: { login: "acme" } } },
  });
  manager.api.listIssueComments = vi.fn().mockResolvedValue([]);
  manager.api.listReviewComments = vi.fn().mockResolvedValue([]);
  manager.api.listRequestedReviewers = vi.fn().mockResolvedValue({ users: [], teams: [] });
  await expect(
    manager.findPullRequestByReference(connection, "token", "https://github.com/acme/web/pull/42", "", []),
  ).resolves.toMatchObject({ result: { prKey, number: 42, repository: "acme/web", sourceBranch: "feature" } });
  await expect(manager.findPullRequestByReference(connection, "token", "#42", "acme/web", [])).resolves.toMatchObject({
    result: { prKey, number: 42 },
  });
  await expect(
    manager.findPullRequestByReference(
      { ...connection, repositoryFilters: ["Acme/Web", "acme/web"] },
      "token",
      "#42",
      "",
      [],
    ),
  ).resolves.toMatchObject({ result: { prKey, number: 42, repository: "acme/web" } });

  getPullRequest.mockClear();
  for (const reference of [
    "https://other.example/acme/web/pull/42",
    "https://",
    "https://github.com/acme/web/issues/42",
  ]) {
    await expect(manager.findPullRequestByReference(connection, "token", reference, "", [])).rejects.toThrow(
      "selected GitHub host",
    );
  }
  expect(getPullRequest).not.toHaveBeenCalled();
});

test("binds a GitHub lookup diff to the verified head and base revisions", async () => {
  const { manager, setPr } = createManager({ tracked: true });
  manager.api.listIssueComments = vi.fn().mockResolvedValue([]);
  manager.api.listReviewComments = vi.fn().mockResolvedValue([]);
  manager.api.listRequestedReviewers = vi.fn().mockResolvedValue({ users: [], teams: [] });
  const listFiles = vi.fn(async () => [{ filename: "src/app.ts", patch: "+new", additions: 1, deletions: 0 }]);
  manager.api.listPullRequestFiles = listFiles;
  const lookup = (diff?: Parameters<typeof manager.findPullRequestByReference>[5]) =>
    manager.findPullRequestByReference(connection, "token", "#42", "acme/web", [], diff);

  await expect(lookup()).resolves.toMatchObject({ result: { headSha: "head-1", baseSha: "base-1" } });
  await expect(lookup({ filePath: "src/app.ts", expectedHeadSha: "old-head" })).rejects.toThrow("revision changed");
  expect(listFiles).not.toHaveBeenCalled();

  const diff = { filePath: "src/app.ts", expectedHeadSha: "head-1", expectedBaseSha: "base-1" };
  await expect(lookup(diff)).resolves.toMatchObject({
    result: { patch: "+new", patchAdditions: 1, patchDeletions: 0 },
  });

  listFiles.mockImplementationOnce(async () => {
    setPr({ base: { sha: "base-2", ref: "main", repo: { full_name: "acme/web" } } });
    return [{ filename: "src/app.ts", patch: "+moved", additions: 1, deletions: 0 }];
  });
  await expect(lookup(diff)).rejects.toThrow("revision changed");
});
