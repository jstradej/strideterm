import { exactGitHubRestId } from "./github-utils.js";
import { GitHubHttpError } from "./github-http-error.js";
import {
  prepareGitHubActionsCommand,
  readGitHubActionsCatalog,
  readGitHubActionsJobLog,
  readGitHubCheckDetail,
} from "./github-actions.js";
import { prepareGitHubActionsDispatch } from "./github-actions-dispatch.js";
import type {
  GitHubActionsCatalogRequest,
  GitHubActionsJobLogRequest,
  GitHubActionsCommandRequest,
  GitHubActionsCommandOutcome,
} from "../shared/github-actions-catalog.js";
import { type EtagJsonAuditEntry } from "./shared/etag-json-client.js";
import type { createGitHubApiReviewThreads } from "./github-api-review-threads.js";
import { GITHUB_API_VERSION, type Connection, type RequestJsonOptions } from "./github-api-support.js";

export interface GitHubApiActionsCtx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- provider JSON is open-ended
  requestJson(url: string, options?: RequestJsonOptions): Promise<any>;
  sessionOptions(connection: Connection | undefined, token: string | undefined): RequestJsonOptions;
  buildApiBase(connection: Connection): string;
  fetchImpl: typeof globalThis.fetch;
  auditLogger: ((entry: EtagJsonAuditEntry) => void) | undefined;
  requestPullRequestWrite: ReturnType<typeof createGitHubApiReviewThreads>["requestPullRequestWrite"];
}

export function createGitHubApiActions(ctx: GitHubApiActionsCtx) {
  const { requestJson, sessionOptions, buildApiBase, requestPullRequestWrite, fetchImpl, auditLogger } = ctx;

  async function getActionsCatalog(connection: Connection, token: string, request: GitHubActionsCatalogRequest) {
    const apiBase = buildApiBase(connection).replace(/\/+$/, "");
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(20_000);
    const signal = session.signal ? AbortSignal.any([session.signal, timeout]) : timeout;
    const read = (path: string, readSignal: AbortSignal) =>
      requestJson(`${apiBase}${path}`, { ...session, signal: readSignal });
    const repositoryPath = request.repository.split("/").map(encodeURIComponent).join("/");
    const permissionTimeout = AbortSignal.timeout(4_000);
    const permissionSignal = session.signal ? AbortSignal.any([session.signal, permissionTimeout]) : permissionTimeout;
    const [catalog, repository] = await Promise.allSettled([
      readGitHubActionsCatalog({
        request,
        read,
        apiBase,
        hostUrl: String(connection.hostUrl || "https://github.com"),
        signal,
      }),
      // Only the UI shows the write access; a caller that does not need it skips the extra repository read.
      request.skipWriteAccess ? Promise.resolve(null) : read(`/repos/${repositoryPath}`, permissionSignal),
    ]);
    session.signal?.throwIfAborted();
    if (
      repository.status === "rejected" &&
      repository.reason instanceof GitHubHttpError &&
      repository.reason.status === 401
    ) {
      throw repository.reason;
    }
    if (catalog.status === "rejected") throw catalog.reason;
    const result = catalog.value;
    const metadata = repository.status === "fulfilled" ? repository.value : null;
    const matches =
      typeof metadata?.full_name === "string" && metadata.full_name.toLowerCase() === request.repository.toLowerCase();
    const push = matches ? metadata.permissions?.push : undefined;
    return {
      ...result,
      repositoryWriteAccess:
        push === true ? ("confirmed" as const) : push === false ? ("denied" as const) : ("unknown" as const),
    };
  }

  async function prepareActionsCommand(connection: Connection, token: string, request: GitHubActionsCommandRequest) {
    const apiBase = buildApiBase(connection).replace(/\/+$/, "");
    const session = sessionOptions(connection, token);
    const freshSignal = () => {
      const timeout = AbortSignal.timeout(10_000);
      return session.signal ? AbortSignal.any([session.signal, timeout]) : timeout;
    };
    const read = (path: string, deadline?: AbortSignal) => {
      const signal = freshSignal();
      return requestJson(`${apiBase}${path}`, {
        ...session,
        signal: deadline ? AbortSignal.any([signal, deadline]) : signal,
        headers: { "Cache-Control": "no-cache" },
      });
    };
    const cloud = apiBase === "https://api.github.com";
    const post = async (path: string, body?: unknown) => {
      const url = `${apiBase}${path}`;
      const start = Date.now();
      let response: Response | undefined;
      try {
        response = await fetchImpl(url, {
          method: "POST",
          redirect: "error",
          signal: freshSignal(),
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${token}`,
            ...(cloud && { "X-GitHub-Api-Version": GITHUB_API_VERSION }),
            ...(body !== undefined && { "Content-Type": "application/json" }),
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        return response;
      } finally {
        const requestId = response?.headers?.get?.("x-github-request-id");
        try {
          auditLogger?.({
            method: "POST",
            url,
            statusCode: response?.status ?? 0,
            success: response?.ok ?? false,
            durationMs: Date.now() - start,
            ...(requestId && { requestId }),
          });
        } catch {
          // A logging failure must not change the result of an Actions submission.
        }
      }
    };
    const isRejected = (status: number) => [400, 401, 403, 404, 409, 422, 429].includes(status);
    if (request.action === "dispatch") {
      const deadline = AbortSignal.timeout(25_000);
      const dispatchRead = (path: string) =>
        requestJson(`${apiBase}${path}`, {
          ...session,
          signal: AbortSignal.any([freshSignal(), deadline]),
          headers: { "Cache-Control": "no-cache" },
        });
      const plan = await prepareGitHubActionsDispatch(
        request,
        apiBase,
        String(connection.hostUrl || (cloud ? "https://github.com" : new URL(apiBase).origin)),
        dispatchRead,
        async (path) => {
          try {
            const ref = await dispatchRead(path);
            if (ref?.ref !== `refs/${decodeURIComponent(path.split("/git/ref/")[1])}`) {
              throw new Error("GitHub did not confirm the requested ref.");
            }
            return true;
          } catch (error) {
            if (error instanceof GitHubHttpError && error.status === 404) return false;
            throw error;
          }
        },
      );
      return {
        ...plan,
        async submit(
          assertCurrent?: () => void,
          onAuthenticationFailure?: (error: GitHubHttpError) => Promise<void>,
        ): Promise<GitHubActionsCommandOutcome> {
          try {
            assertCurrent?.();
            await plan.assertRef();
            deadline.throwIfAborted();
            assertCurrent?.();
          } catch (error) {
            if (error instanceof GitHubHttpError && error.status === 401) {
              await onAuthenticationFailure?.(error);
              return { kind: "rejected" };
            }
            return { kind: "stale" };
          }
          const response = await post(plan.path, { ...plan.body, ...(cloud && { return_run_details: true }) });
          if (response.status === 200) {
            const receipt: unknown = await response.json().catch(() => undefined);
            const id = (receipt as { workflow_run_id?: number } | undefined)?.workflow_run_id;
            return typeof id === "number" && Number.isSafeInteger(id) && id > 0
              ? { kind: "accepted", runId: id }
              : { kind: "accepted" };
          }
          await response.body?.cancel().catch(() => undefined);
          if (response.status === 204) return { kind: "accepted" };
          if (response.status === 401) await onAuthenticationFailure?.(new GitHubHttpError(response, ""));
          return { kind: isRejected(response.status) ? "rejected" : "uncertain" };
        },
      };
    }
    const plan = await prepareGitHubActionsCommand(request, apiBase, read);
    return {
      ...plan,
      async submit(
        assertCurrent?: () => void,
        onAuthenticationFailure?: (error: GitHubHttpError) => Promise<void>,
      ): Promise<GitHubActionsCommandOutcome> {
        try {
          assertCurrent?.();
          await plan.assertRunCurrent();
          assertCurrent?.();
        } catch (error) {
          if (error instanceof GitHubHttpError && error.status === 401) {
            await onAuthenticationFailure?.(error);
            return { kind: "rejected" };
          }
          return { kind: "stale" };
        }
        const kind = await plan.submit(async (path) => {
          const response = await post(path);
          await response.body?.cancel().catch(() => undefined);
          if (response.status === (plan.target.action === "cancel-run" ? 202 : 201)) return "accepted";
          if (response.status === 401) await onAuthenticationFailure?.(new GitHubHttpError(response, ""));
          if (isRejected(response.status)) return "rejected";
          throw new Error(`GitHub returned HTTP ${response.status}.`);
        }, onAuthenticationFailure);
        return { kind };
      },
    };
  }

  function getActionsJobLog(
    connection: Connection,
    token: string,
    request: GitHubActionsJobLogRequest,
    signal?: AbortSignal,
  ) {
    const apiBase = buildApiBase(connection).replace(/\/+$/, "");
    const session = sessionOptions(connection, token);
    const signals = [signal, session.signal, AbortSignal.timeout(20_000)].filter((value): value is AbortSignal =>
      Boolean(value),
    );
    return readGitHubActionsJobLog({
      request,
      read: (path, readSignal) => requestJson(`${apiBase}${path}`, { ...session, signal: readSignal }),
      apiBase,
      token,
      fetchImpl,
      signal: AbortSignal.any(signals),
    });
  }

  async function getCheckDetail(
    connection: Connection,
    token: string,
    target: {
      owner: string;
      repo: string;
      checkRunId: number;
      pullNumber: number;
      headSha: string;
      includeLog: boolean;
      comparePrevious?: boolean;
      annotationPage?: import("../shared/github-check-detail.js").GitHubCheckAnnotationPage;
    },
    signal?: AbortSignal,
  ) {
    const apiBase = buildApiBase(connection).replace(/\/+$/, "");
    const session = sessionOptions(connection, token);
    const signals = [signal, session.signal, AbortSignal.timeout(20_000)].filter((value): value is AbortSignal =>
      Boolean(value),
    );
    return readGitHubCheckDetail({
      fetchImpl,
      read: (path, readSignal) => requestJson(`${apiBase}${path}`, { ...session, signal: readSignal }),
      apiBase,
      hostUrl: String(connection.hostUrl || "https://github.com"),
      token,
      repository: target,
      checkRunId: target.checkRunId,
      pullNumber: target.pullNumber,
      headSha: target.headSha,
      includeLog: target.includeLog,
      comparePrevious: target.comparePrevious,
      annotationPage: target.annotationPage,
      signal: AbortSignal.any(signals),
    });
  }

  async function rerunCheckSuite(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    checkSuiteId: string | number,
    signal?: AbortSignal,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON
  ): Promise<any> {
    const suiteId = exactGitHubRestId(checkSuiteId);
    if (!suiteId) throw new Error("Invalid GitHub check suite ID.");
    const url = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/check-suites/${suiteId}/rerequest`;
    return requestPullRequestWrite(connection, token, url, { method: "POST" }, signal);
  }

  return { getActionsCatalog, prepareActionsCommand, getActionsJobLog, getCheckDetail, rerunCheckSuite };
}
