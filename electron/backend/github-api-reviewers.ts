import type { createGitHubApiPullRequests } from "./github-api-pull-requests.js";
import type { createGitHubApiReviewThreads } from "./github-api-review-threads.js";
import { type Connection, type RequestJsonOptions } from "./github-api-support.js";

export interface GitHubApiReviewersCtx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- provider JSON is open-ended
  requestJson(url: string, options?: RequestJsonOptions): Promise<any>;
  sessionOptions(connection: Connection | undefined, token: string | undefined): RequestJsonOptions;
  nextPage(link: string | null, currentUrl: string): string | undefined;
  buildApiBase(connection: Connection): string;
  buildRequestedReviewersUrl(connection: Connection, owner: string, repo: string, pullNumber: number | string): string;
  graphQLReader: ReturnType<typeof createGitHubApiPullRequests>["graphQLReader"];
  requestPullRequestWrite: ReturnType<typeof createGitHubApiReviewThreads>["requestPullRequestWrite"];
}

export function createGitHubApiReviewers(ctx: GitHubApiReviewersCtx) {
  const {
    requestJson,
    sessionOptions,
    nextPage,
    buildApiBase,
    buildRequestedReviewersUrl,
    graphQLReader,
    requestPullRequestWrite,
  } = ctx;

  async function listRequestedReviewers(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    pullNumber: number | string,
    onIncomplete?: () => void,
    signal?: AbortSignal,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: GitHub API returns open-ended JSON
  ): Promise<any> {
    const url = buildRequestedReviewersUrl(connection, owner, repo, pullNumber);
    const session = sessionOptions(connection, token);
    return requestJson(url, {
      ...session,
      signal: signal && session.signal ? AbortSignal.any([signal, session.signal]) : signal || session.signal,
      onLink: (link) => {
        if (nextPage(link, url)) onIncomplete?.();
      },
    });
  }

  async function getPullRequestReviewerPermission(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    login: string,
    signal?: AbortSignal,
  ): Promise<{ login: string; id: number } | null> {
    const session = sessionOptions(connection, token);
    const result = await requestJson(
      `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/collaborators/${encodeURIComponent(login)}/permission`,
      {
        ...session,
        signal: signal && session.signal ? AbortSignal.any([signal, session.signal]) : signal || session.signal,
      },
    );
    const user = result?.user;
    if (
      !["write", "maintain", "admin"].includes(result?.permission) ||
      typeof user?.login !== "string" ||
      user.login.toLowerCase() !== login.toLowerCase() ||
      !Number.isSafeInteger(user.id) ||
      user.id <= 0
    )
      return null;
    return { login: user.login, id: user.id };
  }

  async function getPullRequestTeamReviewerPermission(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    slug: string,
    signal?: AbortSignal,
  ): Promise<{ login: string; id: number } | null> {
    const base = buildApiBase(connection);
    const session = sessionOptions(connection, token);
    const options = {
      ...session,
      signal: signal && session.signal ? AbortSignal.any([signal, session.signal]) : signal || session.signal,
    };
    const team = await requestJson(
      `${base}/orgs/${encodeURIComponent(owner)}/teams/${encodeURIComponent(slug)}`,
      options,
    );
    if (
      typeof team?.slug !== "string" ||
      team.slug.toLowerCase() !== slug.toLowerCase() ||
      typeof team.organization?.login !== "string" ||
      team.organization.login.toLowerCase() !== owner.toLowerCase() ||
      !Number.isSafeInteger(team.id) ||
      team.id <= 0 ||
      !Number.isSafeInteger(team.organization.id) ||
      team.organization.id <= 0
    )
      return null;

    const repository = await requestJson(
      `${base}/orgs/${encodeURIComponent(owner)}/teams/${encodeURIComponent(team.slug)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      { ...options, headers: { Accept: "application/vnd.github.v3.repository+json" } },
    );
    if (
      typeof repository?.full_name !== "string" ||
      repository.full_name.toLowerCase() !== `${owner}/${repo}`.toLowerCase() ||
      !["push", "maintain", "admin"].some((permission) => repository.permissions?.[permission] === true)
    )
      return null;

    return { login: `${team.organization.login}/${team.slug}`, id: team.id };
  }

  async function hasPreviousTeamReviewRequest(
    connection: Connection,
    token: string,
    target: { nodeId: string; headSha: string; baseSha: string; teamId: number; organization: string; slug: string },
    signal?: AbortSignal,
  ): Promise<boolean> {
    const read = graphQLReader(connection, token, signal);
    let cursor: string | null = null;
    const visited = new Set<string>();
    for (let page = 0; page < 3; page += 1) {
      const response = await read(
        `query PreviousTeamReviewRequest($id: ID!, $before: String) {
          node(id: $id) {
            ... on PullRequest {
              id state headRefOid baseRefOid
              timelineItems(last: 50, before: $before, itemTypes: [REVIEW_REQUESTED_EVENT]) {
                nodes {
                  ... on ReviewRequestedEvent {
                    requestedReviewer { ... on Team { databaseId slug organization { login } } }
                  }
                }
                pageInfo { hasPreviousPage startCursor }
              }
            }
          }
        }`,
        { id: target.nodeId, before: cursor },
      );
      const pr = response?.data?.node;
      const timeline = pr?.timelineItems;
      if (
        response?.errors?.length ||
        pr?.id !== target.nodeId ||
        pr.state !== "OPEN" ||
        pr.headRefOid !== target.headSha ||
        pr.baseRefOid !== target.baseSha ||
        !Array.isArray(timeline?.nodes)
      )
        return false;

      const matchesTeam = timeline.nodes.some(
        (
          event: {
            requestedReviewer?: { databaseId?: number; slug?: string; organization?: { login?: string } };
          } | null,
        ) => {
          const reviewer = event?.requestedReviewer;
          return (
            reviewer?.databaseId === target.teamId &&
            reviewer.slug?.toLowerCase() === target.slug.toLowerCase() &&
            reviewer.organization?.login?.toLowerCase() === target.organization.toLowerCase()
          );
        },
      );
      if (matchesTeam) return true;

      const previous = timeline.pageInfo?.startCursor;
      if (
        timeline.pageInfo?.hasPreviousPage !== true ||
        typeof previous !== "string" ||
        !previous ||
        visited.has(previous)
      ) {
        return false;
      }
      visited.add(previous);
      cursor = previous;
    }
    return false;
  }

  async function requestPullRequestReviewer(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    number: number | string,
    login: string,
    repeat: boolean,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const teamSlug = login.split("/")[1];
    const url = buildRequestedReviewersUrl(connection, owner, repo, number);
    return requestPullRequestWrite(
      connection,
      token,
      repeat ? `${url}/rerequest` : url,
      {
        ...(repeat && { headers: { "X-GitHub-Api-Version": "2026-03-10" } }),
        method: "POST",
        body: teamSlug ? { team_reviewers: [teamSlug] } : { reviewers: [login] },
      },
      signal,
    );
  }

  function writeRequestOptions(connection: Connection, token: string, signal?: AbortSignal): RequestJsonOptions {
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(15_000);
    const signals = [session.signal, signal, timeout].filter((value): value is AbortSignal => Boolean(value));
    return { ...session, signal: AbortSignal.any(signals) };
  }

  async function readPullRequestWriteReceipt(
    connection: Connection,
    token: string,
    owner: string,
    repo: string,
    receipt: { kind: "issues" | "pulls"; id: number } | { kind: "review"; number: number; id: number },
    deadline?: AbortSignal,
  ) {
    if (
      !Number.isSafeInteger(receipt.id) ||
      receipt.id < 1 ||
      (receipt.kind === "review" && (!Number.isSafeInteger(receipt.number) || receipt.number < 1))
    ) {
      throw new Error("Invalid GitHub write receipt identity.");
    }
    const root = `${buildApiBase(connection)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const path =
      receipt.kind === "review"
        ? `/pulls/${receipt.number}/reviews/${receipt.id}`
        : `/${receipt.kind}/comments/${receipt.id}`;
    const session = sessionOptions(connection, token);
    const timeout = AbortSignal.timeout(6000);
    const signal = AbortSignal.any(
      [session.signal, deadline, timeout].filter((value): value is AbortSignal => Boolean(value)),
    );
    const result = await requestJson(`${root}${path}`, {
      ...session,
      headers: { "Cache-Control": "no-cache" },
      signal,
    });
    signal.throwIfAborted();
    return result;
  }

  return {
    listRequestedReviewers,
    getPullRequestReviewerPermission,
    getPullRequestTeamReviewerPermission,
    hasPreviousTeamReviewRequest,
    requestPullRequestReviewer,
    writeRequestOptions,
    readPullRequestWriteReceipt,
  };
}
