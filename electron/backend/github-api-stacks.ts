import {
  type GitHubPullRequestStack,
  type GitHubPullRequestStackLayer,
  type GitHubPullRequestStackMergeScope,
  type GitHubStackBasePreview,
  type GitHubPendingStackRegistration,
} from "../shared/github-pr-lookup.js";
import { GitHubHttpError } from "./github-http-error.js";
import type { createGitHubApiPullRequests } from "./github-api-pull-requests.js";
import type { createGitHubApiReviewThreads } from "./github-api-review-threads.js";
import { type Connection, type RequestJsonOptions, validOptionalGitHubRestId } from "./github-api-support.js";

export interface GitHubApiStacksCtx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- provider JSON is open-ended
  requestJson(url: string, options?: RequestJsonOptions): Promise<any>;
  sessionOptions(connection: Connection | undefined, token: string | undefined): RequestJsonOptions;
  nextPage(link: string | null, currentUrl: string): string | undefined;
  buildApiBase(connection: Connection): string;
  getPullRequest: ReturnType<typeof createGitHubApiPullRequests>["getPullRequest"];
  requestPullRequestWrite: ReturnType<typeof createGitHubApiReviewThreads>["requestPullRequestWrite"];
  stackRequestOptions: ReturnType<typeof createGitHubApiReviewThreads>["stackRequestOptions"];
}

export function createGitHubApiStacks(ctx: GitHubApiStacksCtx) {
  const {
    requestJson,
    sessionOptions,
    nextPage,
    buildApiBase,
    getPullRequest,
    requestPullRequestWrite,
    stackRequestOptions,
  } = ctx;

  async function readStackMembership(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number,
    signal: AbortSignal,
  ) {
    if (!Number.isSafeInteger(pullNumber) || pullNumber < 1) throw new Error("Invalid GitHub pull request number.");
    const url = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/stacks?pull_request=${encodeURIComponent(String(pullNumber))}&per_page=2`;
    const options = stackRequestOptions(connection, token, signal);
    let more = false;
    const result = await requestJson(url, {
      ...options,
      onLink: (link) => {
        more = nextPage(link, url) !== undefined;
      },
    });
    options.signal?.throwIfAborted();
    return { result, more };
  }

  async function getStackMembership(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    signal?: AbortSignal,
  ): Promise<"member" | "none" | "unknown"> {
    const number = Number(pullNumber);
    if (!Number.isSafeInteger(number) || number < 1 || String(number) !== String(pullNumber)) return "unknown";
    try {
      const { result, more } = await readStackMembership(
        connection,
        token,
        owner,
        repo,
        number,
        signal ?? AbortSignal.timeout(8000),
      );
      if (!Array.isArray(result) || more || result.length > 1) return "unknown";
      if (!result.length) return "none";
      const layers = result[0]?.pull_requests;
      return Array.isArray(layers) && layers.some((pr: { number?: unknown } | null) => pr?.number === number)
        ? "member"
        : "unknown";
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof GitHubHttpError && error.status === 401) throw error;
      return "unknown";
    }
  }

  async function previewPullRequestStackBase(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    branch: string,
    deadline = AbortSignal.timeout(8000),
  ): Promise<GitHubStackBasePreview> {
    try {
      const host = new URL(String(connection.hostUrl || "https://github.com"));
      const apiBase = buildApiBase(connection);
      if (host.origin !== "https://github.com" || new URL(apiBase).origin !== "https://api.github.com") {
        return { status: "unsupported" };
      }
      const repository = `${owner}/${repo}`.toLowerCase();
      const scope = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
      const url = `${scope}/pulls?${new URLSearchParams({ state: "open", head: `${owner}:${branch}`, per_page: "2" })}`;
      const options = sessionOptions(connection, token);
      const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
      let more = false;
      const candidates = await requestJson(url, {
        ...options,
        signal,
        onLink: (link) => {
          more = nextPage(link, url) !== undefined;
        },
      });
      signal.throwIfAborted();
      if (!Array.isArray(candidates) || more || candidates.length > 1) return { status: "unknown" };
      if (!candidates.length) return { status: "none" };
      const candidate = candidates[0];
      const number = candidate?.number;
      if (!Number.isSafeInteger(number) || number < 1) return { status: "unknown" };

      const [parent, remoteBranch] = await Promise.all([
        getPullRequest(connection, token, owner, repo, number, signal),
        requestJson(`${scope}/branches/${encodeURIComponent(branch)}`, { ...options, signal }),
      ]);
      const head = parent?.head as
        { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown; id?: unknown } } | undefined;
      const base = parent?.base as
        { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown; id?: unknown } } | undefined;
      const sha = head?.sha;
      if (
        !parent ||
        parent.number !== number ||
        !validOptionalGitHubRestId(candidate.id) ||
        !validOptionalGitHubRestId(parent.id) ||
        (candidate.id != null && candidate.id !== parent.id) ||
        (typeof candidate.node_id === "string" && candidate.node_id !== parent.node_id) ||
        (candidate.state != null && candidate.state !== "open") ||
        candidate.merged_at != null ||
        parent.state !== "open" ||
        parent.merged_at != null ||
        head?.ref !== branch ||
        (candidate.head?.ref != null && candidate.head.ref !== head.ref) ||
        (candidate.base?.ref != null && candidate.base.ref !== base?.ref) ||
        (candidate.base?.sha != null && candidate.base.sha !== base?.sha) ||
        (base?.sha != null && (typeof base.sha !== "string" || !/^[0-9a-f]{40}$/i.test(base.sha))) ||
        (candidate.head?.repo?.id != null && candidate.head.repo.id !== head.repo?.id) ||
        (candidate.base?.repo?.id != null && candidate.base.repo.id !== base?.repo?.id) ||
        !validOptionalGitHubRestId(head.repo?.id) ||
        !validOptionalGitHubRestId(base?.repo?.id) ||
        (head.repo?.id != null && base?.repo?.id != null && head.repo.id !== base.repo.id) ||
        typeof sha !== "string" ||
        !/^[0-9a-f]{40}$/i.test(sha) ||
        candidate.head?.sha !== sha ||
        remoteBranch?.name !== branch ||
        remoteBranch.commit?.sha !== sha ||
        String(head.repo?.full_name || "").toLowerCase() !== repository ||
        String(base?.repo?.full_name || "").toLowerCase() !== repository ||
        typeof base?.ref !== "string" ||
        !base.ref ||
        base.ref === branch
      ) {
        return { status: "unknown" };
      }
      const parentUrl = new URL(`/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pull/${number}`, host).href;
      const parentNodeId = typeof parent.node_id === "string" && parent.node_id ? parent.node_id : undefined;
      const parentIdentity = {
        parentNumber: number,
        parentUrl,
        parentHeadSha: sha,
        ...(typeof base.sha === "string" && { parentBaseSha: base.sha }),
        ...(typeof parent.id === "number" && { parentRestId: parent.id }),
        ...(parentNodeId && { parentNodeId }),
      };
      const stack = await getPullRequestStack(connection, token, owner, repo, number, sha, signal, {
        restId: parent.id,
        nodeId: parentNodeId,
        baseSha: parentIdentity.parentBaseSha,
      });
      signal.throwIfAborted();
      if (stack.status === "none") return { status: "create", ...parentIdentity, trunk: base.ref };
      if (stack.status !== "member") {
        return { status: stack.status };
      }
      if (
        !stack.open ||
        !stack.id ||
        stack.layers.at(-1)?.number !== number ||
        !["open", "draft"].includes(stack.layers.at(-1)?.state || "")
      ) {
        return { status: "not-top" };
      }
      return {
        status: "append",
        ...parentIdentity,
        trunk: stack.trunk,
        stackNumber: stack.number,
        stackId: stack.id,
      };
    } catch (error) {
      if (error instanceof GitHubHttpError && error.status === 401) throw error;
      return { status: "unknown" };
    }
  }

  async function registerPullRequestInStack(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    number: number,
    registration: GitHubPendingStackRegistration,
    assertCurrent: () => void,
  ): Promise<number> {
    if (!Number.isSafeInteger(number) || number < 1) {
      throw new Error("Invalid GitHub pull request number for stack registration.");
    }
    const apiBase = buildApiBase(connection);
    if (
      new URL(apiBase).origin !== "https://api.github.com" ||
      new URL(String(connection.hostUrl || "https://github.com")).origin !== "https://github.com"
    ) {
      throw new Error("Stack registration is unavailable for this GitHub host.");
    }
    const { base } = registration;
    const repository = `${owner}/${repo}`.toLowerCase();
    const preflight = AbortSignal.timeout(15_000);
    const readPr = (signal: AbortSignal) => getPullRequest(connection, token, owner, repo, number, signal);
    const pr = await readPr(preflight);
    const head = pr?.head as { ref?: string; sha?: string; repo?: { id?: unknown; full_name?: string } } | undefined;
    const target = pr?.base as { ref?: string; sha?: string; repo?: { id?: unknown; full_name?: string } } | undefined;
    const restId = pr?.id;
    const repositoryId = target?.repo?.id;
    if (
      !pr ||
      pr.number !== number ||
      !validOptionalGitHubRestId(restId) ||
      !validOptionalGitHubRestId(repositoryId) ||
      target?.repo?.full_name?.toLowerCase() !== repository ||
      (registration.repositoryId !== undefined && String(repositoryId) !== registration.repositoryId) ||
      (registration.sourceRepositoryId !== undefined && head?.repo?.id !== registration.sourceRepositoryId) ||
      (registration.pullRequestRestId !== undefined && restId !== registration.pullRequestRestId) ||
      (registration.pullRequestNodeId && pr.node_id !== registration.pullRequestNodeId)
    ) {
      throw new Error("GitHub did not verify the registered pull request's identity.");
    }
    const parentIdentity = { number: base.parentNumber, restId: base.parentRestId, nodeId: base.parentNodeId };
    const readMembership = (signal: AbortSignal) =>
      getPullRequestStack(connection, token, owner, repo, number, head?.sha, signal, {
        restId,
        repositoryId,
        nodeId: typeof pr.node_id === "string" ? pr.node_id : undefined,
        parent: parentIdentity,
      });
    const alreadyRegistered = (
      stack: GitHubPullRequestStack,
    ): stack is Extract<GitHubPullRequestStack, { status: "member" }> => {
      if (stack.status !== "member" || stack.trunk !== base.trunk) return false;
      if (base.status === "append" && (stack.number !== base.stackNumber || stack.id !== base.stackId)) return false;
      const index = stack.layers.findIndex((layer) => layer.number === number);
      return (
        index > 0 && (base.status !== "create" || index === 1) && stack.layers[index - 1].number === base.parentNumber
      );
    };
    const nodeId = typeof pr.node_id === "string" && pr.node_id ? pr.node_id : undefined;
    const confirmMembershipIdentity = async (signal: AbortSignal) => {
      signal.throwIfAborted();
      assertCurrent();
      if (nodeId == null && restId == null && repositoryId == null) return;
      const confirmedPr = await readPr(signal);
      signal.throwIfAborted();
      const confirmedHead = confirmedPr?.head as typeof head;
      const confirmedBase = confirmedPr?.base as typeof target;
      assertCurrent();
      if (
        confirmedPr?.number !== number ||
        (nodeId !== undefined && confirmedPr.node_id !== nodeId) ||
        (restId != null && confirmedPr.id !== restId) ||
        (repositoryId != null && confirmedBase?.repo?.id !== repositoryId) ||
        confirmedBase?.repo?.full_name?.toLowerCase() !== repository ||
        confirmedBase?.ref !== target.ref ||
        confirmedHead?.ref !== head?.ref ||
        confirmedHead?.sha !== head?.sha ||
        confirmedHead?.repo?.id !== head?.repo?.id ||
        confirmedHead?.repo?.full_name?.toLowerCase() !== head?.repo?.full_name?.toLowerCase()
      ) {
        throw new Error(
          "GitHub did not confirm the registered pull request's identity after reading stack membership.",
        );
      }
    };
    const membership = await readMembership(preflight);
    preflight.throwIfAborted();
    if (alreadyRegistered(membership)) {
      await confirmMembershipIdentity(preflight);
      return membership.number;
    }
    if (membership.status !== "none")
      throw new Error("GitHub did not confirm that the pull request can be registered.");

    if (
      pr.state !== "open" ||
      pr.merged_at != null ||
      head?.ref !== registration.sourceBranch ||
      target.ref !== registration.targetBranch ||
      !head.sha ||
      !/^[0-9a-f]{40}$/i.test(head.sha) ||
      !validOptionalGitHubRestId(head.repo?.id) ||
      head.repo?.full_name?.toLowerCase() !== repository
    ) {
      throw new Error("GitHub did not verify the open pull request's repository and branches.");
    }

    const fresh = await previewPullRequestStackBase(
      connection,
      token,
      owner,
      repo,
      registration.targetBranch,
      preflight,
    );
    preflight.throwIfAborted();
    if (
      fresh.status !== base.status ||
      fresh.parentNumber !== base.parentNumber ||
      fresh.parentHeadSha !== base.parentHeadSha ||
      (base.parentBaseSha !== undefined && fresh.parentBaseSha !== base.parentBaseSha) ||
      (base.parentNodeId !== undefined && fresh.parentNodeId !== base.parentNodeId) ||
      (base.parentRestId !== undefined && fresh.parentRestId !== base.parentRestId) ||
      fresh.trunk !== base.trunk ||
      (fresh.status === "append" &&
        base.status === "append" &&
        (fresh.stackNumber !== base.stackNumber || fresh.stackId !== base.stackId))
    ) {
      throw new Error("The confirmed stack base changed. Open the pull request on GitHub to review it.");
    }
    parentIdentity.restId ??= fresh.parentRestId;
    parentIdentity.nodeId ??= fresh.parentNodeId;
    const currentMembership = await readMembership(preflight);
    preflight.throwIfAborted();
    if (alreadyRegistered(currentMembership)) {
      await confirmMembershipIdentity(preflight);
      return currentMembership.number;
    }
    if (currentMembership.status !== "none") {
      throw new Error("GitHub did not confirm that the pull request can be registered.");
    }
    const latest = await readPr(preflight);
    preflight.throwIfAborted();
    const latestHead = latest?.head as typeof head;
    const latestTarget = latest?.base as typeof target;
    if (
      latest?.number !== number ||
      latest.state !== "open" ||
      latest.merged_at != null ||
      (restId != null && latest.id !== restId) ||
      latest.node_id !== pr.node_id ||
      latestHead?.ref !== head.ref ||
      latestHead?.sha !== head.sha ||
      latestHead.repo?.id !== head.repo?.id ||
      latestHead.repo?.full_name?.toLowerCase() !== repository ||
      latestTarget?.ref !== target.ref ||
      latestTarget?.sha !== target.sha ||
      latestTarget?.repo?.id !== target.repo?.id ||
      latestTarget?.repo?.full_name?.toLowerCase() !== repository
    ) {
      throw new Error("The pull request changed while checking the stack base. Review it before registering again.");
    }
    const scope = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/stacks`;
    const url = base.status === "append" ? `${scope}/${base.stackNumber}/add` : scope;
    assertCurrent();
    let submissionError: unknown;
    try {
      await requestPullRequestWrite(
        connection,
        token,
        url,
        {
          headers: stackRequestOptions(connection, token).headers,
          method: "POST",
          body: { pull_requests: base.status === "append" ? [number] : [base.parentNumber, number] },
        },
        preflight,
      );
    } catch (error) {
      if (
        error instanceof GitHubHttpError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408 &&
        error.status !== 409
      ) {
        throw error;
      }
      submissionError = error;
    }
    assertCurrent();
    const readback = AbortSignal.timeout(8000);
    const verified = await readMembership(readback);
    if (!alreadyRegistered(verified)) {
      assertCurrent();
      throw new Error("GitHub did not confirm stack registration.", { cause: submissionError });
    }
    await confirmMembershipIdentity(readback);
    return verified.number;
  }

  async function getPullRequestStack(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number,
    expectedHeadSha: string | undefined,
    signal = AbortSignal.timeout(8000),
    expectedIdentity?: {
      restId?: unknown;
      repositoryId?: unknown;
      nodeId?: string;
      baseSha?: string;
      sourceBranch?: string;
      targetBranch?: string;
      sourceRepositoryId?: number;
      draft?: boolean;
      parent?: { number: number; restId?: number; nodeId?: string };
    },
  ): Promise<GitHubPullRequestStack> {
    try {
      const { result, more } = await readStackMembership(connection, token, owner, repo, pullNumber, signal);
      if (!Array.isArray(result) || more) return { status: "unknown" };
      if (!result.length) return { status: "none" };
      if (result.length !== 1) return { status: "unknown" };
      const entry = result[0];
      if (!Number.isSafeInteger(entry?.number) || entry.number < 1 || !Number.isSafeInteger(entry.id) || entry.id < 1) {
        return { status: "unknown" };
      }
      const apiRepository = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
      const url = `${apiRepository}/stacks/${entry.number}`;
      const sameUrl = (actual: unknown, expected: string) =>
        typeof actual === "string" && actual.toLowerCase() === expected.toLowerCase();
      if (
        !sameUrl(entry.url, url) ||
        !Array.isArray(entry.pull_requests) ||
        !entry.pull_requests.some((layer: { number?: unknown } | null) => layer?.number === pullNumber)
      ) {
        return { status: "unknown" };
      }

      const detailOptions = stackRequestOptions(connection, token, signal);
      const detail = await requestJson(url, detailOptions);
      detailOptions.signal?.throwIfAborted();
      const trunk = detail?.base?.ref;
      if (
        detail?.id !== entry.id ||
        detail?.number !== entry.number ||
        !sameUrl(detail?.url, url) ||
        typeof trunk !== "string" ||
        !trunk.trim() ||
        trunk !== entry.base?.ref ||
        !Array.isArray(detail?.pull_requests) ||
        detail.pull_requests.length !== entry.pull_requests.length ||
        detail.pull_requests.length > 100
      ) {
        return { status: "unknown" };
      }
      const webHost = new URL(String(connection.hostUrl || "https://github.com"));
      const seen = new Set<number>();
      const seenRestIds = new Set<number>();
      const seenNodeIds = new Set<string>();
      const layers: GitHubPullRequestStackLayer[] = [];
      const expectedParent = expectedIdentity?.parent;
      for (const [index, layer] of detail.pull_requests.entries()) {
        const number = layer?.number;
        const listed = entry.pull_requests[index];
        const mergedAt: unknown = layer?.merged_at;
        const webUrl = new URL(`/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pull/${number}`, webHost)
          .href;
        if (
          !Number.isSafeInteger(number) ||
          number < 1 ||
          seen.has(number) ||
          listed?.number !== number ||
          !validOptionalGitHubRestId(listed.id) ||
          !validOptionalGitHubRestId(layer.id) ||
          (layer.id != null && seenRestIds.has(layer.id)) ||
          (layer.node_id != null &&
            (typeof layer.node_id !== "string" || !layer.node_id.trim() || seenNodeIds.has(layer.node_id))) ||
          (listed.id != null && listed.id !== layer.id) ||
          (listed.node_id != null && listed.node_id !== layer.node_id) ||
          !sameUrl(layer.url, `${apiRepository}/pulls/${number}`) ||
          !sameUrl(layer.html_url, webUrl) ||
          (layer.state !== "open" && layer.state !== "closed") ||
          (mergedAt != null &&
            (layer.state !== "closed" || typeof mergedAt !== "string" || !Number.isFinite(Date.parse(mergedAt)))) ||
          (number === pullNumber &&
            ((expectedHeadSha && layer.head?.sha !== expectedHeadSha) ||
              (expectedIdentity?.baseSha !== undefined &&
                ((layer.base?.sha != null && layer.base.sha !== expectedIdentity.baseSha) ||
                  (listed.base?.sha != null && listed.base.sha !== expectedIdentity.baseSha))) ||
              (expectedIdentity?.repositoryId != null &&
                ((layer.base?.repo?.id != null && layer.base.repo.id !== expectedIdentity.repositoryId) ||
                  (listed.base?.repo?.id != null && listed.base.repo.id !== expectedIdentity.repositoryId))) ||
              (expectedIdentity?.restId != null && layer.id !== expectedIdentity.restId) ||
              (expectedIdentity?.nodeId && layer.node_id !== expectedIdentity.nodeId))) ||
          (expectedParent &&
            number === expectedParent.number &&
            ((expectedParent.restId !== undefined && layer.id !== expectedParent.restId) ||
              (expectedParent.nodeId !== undefined && layer.node_id !== expectedParent.nodeId)))
        ) {
          return { status: "unknown" };
        }
        seen.add(number);
        if (layer.id != null) seenRestIds.add(layer.id);
        if (typeof layer.node_id === "string") seenNodeIds.add(layer.node_id);
        layers.push({
          number,
          ...(typeof layer.node_id === "string" && { nodeId: layer.node_id }),
          ...(typeof layer.id === "number" && { restId: layer.id }),
          webUrl,
          title: typeof layer.title === "string" ? layer.title.slice(0, 500) : `PR #${number}`,
          state: layer.state === "closed" ? (mergedAt != null ? "merged" : "closed") : layer.draft ? "draft" : "open",
        });
      }
      const targetIndex = layers.findIndex((layer) => layer.number === pullNumber);
      const stackRepositoryId = detail.pull_requests[targetIndex]?.base?.repo?.id;
      const mergeLayers: GitHubPullRequestStackMergeScope["layers"] = [];
      let verifiedScope =
        webHost.origin === "https://github.com" &&
        new URL(apiRepository).origin === "https://api.github.com" &&
        entry.open === true &&
        detail.open === true &&
        layers[targetIndex]?.state === "open" &&
        Boolean(expectedHeadSha);
      if (verifiedScope) {
        for (const [index, layer] of layers.slice(0, targetIndex + 1).entries()) {
          const listed = entry.pull_requests[index];
          const recorded = detail.pull_requests[index];
          if (
            listed.state !== recorded.state ||
            listed.draft !== recorded.draft ||
            (listed.merged_at ?? null) !== (recorded.merged_at ?? null)
          ) {
            verifiedScope = false;
            break;
          }
          if (layer.state !== "open" && layer.state !== "draft") continue;
          const headSha = recorded.head?.sha;
          const baseSha = recorded.base?.sha;
          const sourceBranch = recorded.head?.ref;
          const targetBranch = recorded.base?.ref;
          const sourceRepositoryId = recorded.head?.repo?.id;
          const targetRepositoryId = recorded.base?.repo?.id;
          const nodeId = recorded.node_id;
          if (
            typeof recorded.draft !== "boolean" ||
            (listed.id ?? null) !== (recorded.id ?? null) ||
            typeof headSha !== "string" ||
            !/^[0-9a-f]{40}$/i.test(headSha) ||
            typeof baseSha !== "string" ||
            !/^[0-9a-f]{40}$/i.test(baseSha) ||
            typeof nodeId !== "string" ||
            !nodeId ||
            typeof sourceBranch !== "string" ||
            !sourceBranch ||
            typeof targetBranch !== "string" ||
            !targetBranch ||
            !Number.isSafeInteger(sourceRepositoryId) ||
            sourceRepositoryId < 1 ||
            !Number.isSafeInteger(targetRepositoryId) ||
            targetRepositoryId < 1 ||
            targetRepositoryId !== stackRepositoryId ||
            (layer.number === pullNumber &&
              ((expectedIdentity?.sourceBranch !== undefined && sourceBranch !== expectedIdentity.sourceBranch) ||
                (expectedIdentity?.targetBranch !== undefined && targetBranch !== expectedIdentity.targetBranch) ||
                (expectedIdentity?.sourceRepositoryId !== undefined &&
                  sourceRepositoryId !== expectedIdentity.sourceRepositoryId) ||
                (expectedIdentity?.draft !== undefined && recorded.draft !== expectedIdentity.draft))) ||
            headSha !== listed.head?.sha ||
            recorded.node_id !== listed.node_id ||
            recorded.head?.ref !== listed.head?.ref ||
            recorded.base?.ref !== listed.base?.ref ||
            recorded.base?.sha !== listed.base?.sha ||
            recorded.head?.repo?.id !== listed.head?.repo?.id ||
            recorded.base?.repo?.id !== listed.base?.repo?.id
          ) {
            verifiedScope = false;
            break;
          }
          mergeLayers.push({
            number: layer.number,
            nodeId,
            ...(typeof recorded.id === "number" && { restId: recorded.id }),
            headSha,
            baseSha,
            sourceBranch,
            targetBranch,
            sourceRepositoryId,
            targetRepositoryId,
            draft: layer.state === "draft",
          });
        }
      }
      return {
        status: "member",
        number: detail.number,
        trunk,
        layers,
        id: detail.id,
        ...(entry.open === true && detail.open === true && { open: true as const }),
        ...(verifiedScope && { mergeScope: { stackId: detail.id, target: pullNumber, layers: mergeLayers } }),
      };
    } catch (error) {
      if (error instanceof GitHubHttpError && error.status === 401) throw error;
      return {
        status: error instanceof GitHubHttpError && [405, 501].includes(error.status) ? "unsupported" : "unknown",
      };
    }
  }

  return { getStackMembership, previewPullRequestStackBase, registerPullRequestInStack, getPullRequestStack };
}
