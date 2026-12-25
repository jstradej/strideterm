import type { GitHubManager } from "./github-manager.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { assertPrKeyBelongsToProvider } from "./shared/provider-utils.js";
import { createGitHubApi, GitHubHttpError } from "./github-api.js";
import type { GitHubCheckRerunReceipt } from "./azure-review-store.js";
import { gitHubCheckRerunUnconfirmed } from "../shared/github-check-detail.js";
import { gitHubDiffRevision, gitHubBaseRepositoryId } from "./github-review-anchor.js";
import {
  stripRefsPrefix,
  exactGitHubRestId,
  gitHubPullRequestLockKeys,
  matchesPinnedPullRequest,
} from "./github-utils.js";
import {
  type CheckItem,
  matchesGitHubSourceRepository,
  matchesGitHubPullRequest,
  githubConnectionScopeFingerprint,
} from "./github-manager-support.js";

export async function rerunCheck(
  this: GitHubManager,
  prKey: string,
  checkItem: CheckItem,
  viewerProfileId?: string | null,
): Promise<Record<string, unknown>> {
  assertPrKeyBelongsToProvider("github", prKey);
  const current = this.findActionSummary(prKey);
  const pr = current?.pullRequest as
    | {
        headSha?: string;
        targetCommitId?: string;
        number?: number;
        nodeId?: string;
        restId?: number;
        sourceRefName?: string;
        targetRefName?: string;
      }
    | undefined;
  const repo = current?.repository as { owner?: string; name?: string; id?: string | number } | undefined;
  const checkId = exactGitHubRestId(String(checkItem.id || "").match(/^check:(\d+)$/)?.[1]);
  const requestedSuiteId = exactGitHubRestId(checkItem.checkSuiteId);
  if (
    !current?.connectionId ||
    !repo?.owner ||
    !repo?.name ||
    !pr?.headSha ||
    !pr.number ||
    !checkId ||
    checkItem.kind !== "check" ||
    !requestedSuiteId
  ) {
    throw new Error("Refresh the GitHub pull request before requesting a check rerun.");
  }
  const { owner, name } = repo;
  const { number, headSha } = pr;
  if (
    (checkItem.expectedPullRequestNodeId !== undefined && checkItem.expectedPullRequestNodeId !== pr.nodeId) ||
    (checkItem.expectedPullRequestRestId !== undefined && checkItem.expectedPullRequestRestId !== pr.restId)
  ) {
    throw new Error("The confirmed pull request identity changed. Refresh Checks before requesting a rerun.");
  }
  if (checkItem.expectedHeadSha !== undefined && checkItem.expectedHeadSha !== headSha) {
    throw new Error("The confirmed revision changed. Refresh Checks before requesting a rerun.");
  }
  if (checkItem.expectedBaseSha !== undefined && checkItem.expectedBaseSha !== pr.targetCommitId) {
    throw new Error("The confirmed base revision changed. Refresh Checks before requesting a rerun.");
  }
  if (
    (checkItem.expectedConnectionId !== undefined && checkItem.expectedConnectionId !== current.connectionId) ||
    (checkItem.expectedConnectionRevision !== undefined &&
      checkItem.expectedConnectionRevision !== this.getConnectionScopeRevision(String(current.connectionId)))
  ) {
    throw new Error("The GitHub connection changed. Refresh Checks before requesting a rerun.");
  }
  const { connection, token } = this.resolveViewerConnection(String(current.connectionId), viewerProfileId);
  const api = this.api as ReturnType<typeof createGitHubApi>;
  const suppliedId = checkItem.requestId ?? randomUUID();
  const parsedRequestId = z.uuid().safeParse(suppliedId);
  if (!parsedRequestId.success) {
    throw new Error("Invalid GitHub check rerun request ID.");
  }
  const requestId = parsedRequestId.data.toLowerCase();
  const target = createHash("sha256")
    .update(
      JSON.stringify([
        connection.id,
        githubConnectionScopeFingerprint(connection),
        prKey,
        headSha,
        checkId,
        requestedSuiteId,
        ...(checkItem.expectedBaseSha === undefined ? [] : [checkItem.expectedBaseSha]),
      ]),
    )
    .digest("hex");
  const unconfirmed = gitHubCheckRerunUnconfirmed;
  const currentConnection = this.currentConnectionFor(connection, token);
  const origin = new URL(String(connection.apiBaseUrl || "https://api.github.com")).origin;
  const key = JSON.stringify([origin, owner.toLowerCase(), name.toLowerCase(), requestedSuiteId]);
  const suite = createHash("sha256").update(key).digest("hex");
  const prLockKeys = gitHubPullRequestLockKeys([origin, requestedSuiteId], `${owner}/${name}`, number, pr);
  const suiteIdentities = [pr.nodeId && ["node", pr.nodeId], pr.restId !== undefined && ["rest", pr.restId]].flatMap(
    (identity) =>
      identity
        ? [
            createHash("sha256")
              .update(JSON.stringify([origin, requestedSuiteId, identity]))
              .digest("hex"),
          ]
        : [],
  );
  const receiptIdentity = { target, suite, ...(suiteIdentities.length && { suiteIdentities }) };
  const lockKeys = [key, requestId, ...prLockKeys];
  if (lockKeys.some((lockKey) => this.rerunningCheckSuites.has(lockKey))) {
    throw new Error("A rerun request for this GitHub check suite is already in progress.");
  }
  for (const lockKey of lockKeys) this.rerunningCheckSuites.add(lockKey);
  try {
    return await this.withAuthenticatedWrite(connection, token, async (assertCurrent) => {
      const matchesSuiteIdentity = (entry: GitHubCheckRerunReceipt) =>
        suiteIdentities.some(
          (identity) => entry.suiteIdentity === identity || entry.suiteIdentities?.includes(identity),
        );
      const receipt = this.reviewStore.getGitHubCheckRerun(requestId);
      if (receipt) {
        if (
          receipt.target !== target ||
          ((receipt.suiteIdentity || receipt.suiteIdentities?.length) && !matchesSuiteIdentity(receipt)) ||
          (receipt.suiteIdentities?.length === 2 &&
            suiteIdentities.length === 2 &&
            !suiteIdentities.every((identity) => receipt.suiteIdentities?.includes(identity)))
        ) {
          throw new Error("The GitHub check rerun request ID has a different target.");
        }
        if (receipt.status === "accepted") return current;
        if (receipt.status === "rejected") throw new Error("GitHub already rejected this check rerun request.");
        throw new Error(unconfirmed);
      }
      const previous = Object.values(this.reviewStore.getState().githubCheckReruns ?? {}).findLast(
        (entry) =>
          entry &&
          entry.status !== "rejected" &&
          (entry.suite === suite || entry.target === target || matchesSuiteIdentity(entry)),
      );
      if (previous?.status === "pending" && checkItem.verifiedPriorRerun !== true) {
        throw new Error(unconfirmed);
      }
      const preflight = AbortSignal.timeout(15_000);
      const readRevision = async () => {
        const result = await api.getPullRequest(connection, token, owner, name, number, preflight);
        preflight.throwIfAborted();
        if (
          !matchesGitHubPullRequest(result, `${owner}/${name}`, number) ||
          (pr.nodeId && result.node_id !== pr.nodeId) ||
          (pr.restId !== undefined && result.id !== pr.restId)
        ) {
          throw new Error("GitHub did not return this pull request.");
        }
        const head = result.head as { ref?: string; repo?: { id?: number; full_name?: string } } | undefined;
        const sourceRepositoryName = head?.repo?.full_name;
        return {
          revision: gitHubDiffRevision(result),
          sourceBranch: head?.ref,
          matchesSourceRepository: matchesGitHubSourceRepository(result, current.sourceRepository),
          sourceRepositoryId: head?.repo?.id,
          sourceRepositoryName:
            typeof sourceRepositoryName === "string" ? sourceRepositoryName.toLowerCase() : undefined,
          targetBranch: (result.base as { ref?: string } | undefined)?.ref,
          repositoryId: gitHubBaseRepositoryId(result),
          nodeId: result.node_id,
          restId: result.id,
        };
      };
      const confirmed = await readRevision();
      if (repo.id && confirmed.repositoryId !== String(repo.id)) {
        throw new Error("The confirmed GitHub repository changed. Refresh Checks before requesting a rerun.");
      }
      if (confirmed.revision?.headSha !== headSha) throw new Error("The pull request head changed. Refresh Checks.");
      if (pr.targetCommitId && confirmed.revision.baseSha !== pr.targetCommitId)
        throw new Error("The pull request base changed. Refresh Checks.");
      if (
        (pr.sourceRefName && confirmed.sourceBranch !== stripRefsPrefix(pr.sourceRefName)) ||
        !confirmed.matchesSourceRepository
      ) {
        throw new Error("The pull request source changed. Refresh Checks.");
      }
      if (pr.targetRefName && confirmed.targetBranch !== stripRefsPrefix(pr.targetRefName)) {
        throw new Error("The pull request base changed. Refresh Checks.");
      }
      const verifySuite = async () => {
        const runs = await api.listCheckRuns(connection, token, owner, name, headSha, preflight);
        preflight.throwIfAborted();
        const selected = runs.filter((run: { id?: unknown } | null) => exactGitHubRestId(run?.id) === checkId);
        const [run] = selected;
        if (
          selected.length !== 1 ||
          run.head_sha !== headSha ||
          exactGitHubRestId(run.check_suite?.id) !== requestedSuiteId ||
          (run.check_suite?.head_sha != null && run.check_suite.head_sha !== headSha)
        ) {
          throw new Error("This check suite could not be verified for the current pull request revision.");
        }
      };
      await verifySuite();
      const recordRejected = () =>
        this.reviewStore.recordGitHubCheckRerun(requestId, { ...receiptIdentity, status: "rejected" }).catch(() => {
          this.log.warn("Could not save rejected GitHub check rerun receipt", { requestId });
        });
      assertCurrent();
      await this.reviewStore.recordGitHubCheckRerun(requestId, { ...receiptIdentity, status: "pending" });
      try {
        assertCurrent();
        await verifySuite();
        const latest = await readRevision();
        const latestSummary = this.findActionSummary(prKey);
        const latestPull = latestSummary?.pullRequest as typeof pr;
        const latestSource = latestSummary?.sourceRepository as { id?: string; fullName?: string } | null | undefined;
        const latestRepo = latestSummary?.repository as typeof repo;
        if (
          latestSummary?.connectionId !== current.connectionId ||
          latestPull?.number !== number ||
          latestRepo?.owner !== owner ||
          latestRepo?.name !== name ||
          (latestRepo.id && String(latestRepo.id) !== latest.repositoryId) ||
          !matchesPinnedPullRequest(latest.nodeId, latest.restId, latestPull)
        ) {
          throw new Error("The GitHub pull request identity changed. Refresh Checks.");
        }
        if (
          latest.nodeId !== confirmed.nodeId ||
          latest.restId !== confirmed.restId ||
          latest.repositoryId !== confirmed.repositoryId
        ) {
          throw new Error("The GitHub pull request identity changed. Refresh Checks.");
        }
        if (latest.revision?.headSha !== headSha || latestPull.headSha !== headSha) {
          throw new Error("The pull request head changed. Refresh Checks.");
        }
        if (
          latest.sourceBranch !== confirmed.sourceBranch ||
          latest.sourceRepositoryId !== confirmed.sourceRepositoryId ||
          latest.sourceRepositoryName !== confirmed.sourceRepositoryName ||
          (latestPull.sourceRefName && stripRefsPrefix(latestPull.sourceRefName) !== latest.sourceBranch) ||
          (latestSource?.id && latestSource.id !== String(latest.sourceRepositoryId)) ||
          (latestSource?.fullName && latestSource.fullName.toLowerCase() !== latest.sourceRepositoryName)
        ) {
          throw new Error("The pull request source changed. Refresh Checks.");
        }
        if (
          latest.revision.baseSha !== confirmed.revision.baseSha ||
          latest.targetBranch !== confirmed.targetBranch ||
          (latestPull.targetCommitId && latestPull.targetCommitId !== latest.revision.baseSha) ||
          (latestPull.targetRefName && stripRefsPrefix(latestPull.targetRefName) !== latest.targetBranch)
        ) {
          throw new Error("The pull request base changed. Refresh Checks.");
        }
        preflight.throwIfAborted();
        assertCurrent();
      } catch (error) {
        await recordRejected();
        throw error;
      }
      try {
        await api.rerunCheckSuite(connection, token, owner, name, requestedSuiteId, preflight);
        await this.reviewStore.recordGitHubCheckRerun(requestId, { ...receiptIdentity, status: "accepted" });
      } catch (error) {
        if (error instanceof GitHubHttpError && error.status >= 400 && error.status < 500 && error.status !== 408) {
          await recordRejected();
          throw error;
        }
        throw new Error(unconfirmed, { cause: error });
      }
      // The rerun is accepted; the refresh is background work so a relay caller is not
      // held past its 30 s limit. Its snapshot update reaches clients through the
      // "updated" broadcast.
      if (currentConnection()) {
        this.ensurePullRequestDetail(prKey, { force: true }).catch((error: unknown) => {
          this.log.warn("GitHub accepted the check rerun but the follow-up refresh failed", {
            prKey,
            err: error instanceof Error ? error.message : String(error),
          });
        });
        return current;
      }
      return { prKey };
    });
  } finally {
    for (const lockKey of lockKeys) this.rerunningCheckSuites.delete(lockKey);
  }
}
