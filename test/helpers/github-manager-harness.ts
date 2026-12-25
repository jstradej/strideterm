/**
 * Shared set-up for the GitHubManager tests split from `github-manager.test.ts`: fake stores, the fetch stub and `createManager`.
 */
import { vi } from "vitest";
import { GitHubManager } from "../../electron/backend/github-manager.js";

export function createCredentialStore(secrets: Record<string, string> = {}) {
  return {
    getSecret(ref: string) {
      return secrets[ref] || "";
    },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createReviewStore(initial: any = {}) {
  const state = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    trackedPullRequests: initial.trackedPullRequests || ({} as Record<string, any>),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    connections: initial.connections || ({} as Record<string, any>),
  };
  return {
    getState() {
      return state;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getTrackedPullRequest(key: any) {
      return state.trackedPullRequests[key] || null;
    },
    async upsertTrackedPullRequest(
      key: string,
      patch: Record<string, unknown>,
      assertCurrent?: (current: Record<string, unknown> | undefined) => void,
    ) {
      assertCurrent?.(state.trackedPullRequests[key]);
      state.trackedPullRequests[key] = {
        ...(state.trackedPullRequests[key] || {}),
        ...patch,
      };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async upsertConnectionState(connectionId: any, patch: any) {
      state.connections[connectionId] = {
        ...(state.connections[connectionId] || {}),
        ...patch,
      };
    },
  };
}

export function jsonOk(data: unknown, headers: Readonly<Record<string, string>> = {}) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name?: string) => (name ? (headers[name.toLowerCase()] ?? null) : null) },
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function searchItem(owner: string, repo: string, number: number): any {
  return {
    number,
    pull_request: { url: `https://api.github.com/repos/${owner}/${repo}/pulls/${number}` },
    repository_url: `https://api.github.com/repos/${owner}/${repo}`,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function defaultPr(owner: string, repo: string, number: number, overrides: Record<string, any> = {}): any {
  return {
    number,
    title: `PR #${number}`,
    body: "",
    state: "open",
    draft: false,
    url: `https://api.github.com/repos/${owner}/${repo}/pulls/${number}`,
    html_url: `https://github.com/${owner}/${repo}/pull/${number}`,
    created_at: "2026-03-17T08:00:00.000Z",
    updated_at: "2026-03-17T09:00:00.000Z",
    merged_at: null,
    closed_at: null,
    mergeable: true,
    mergeable_state: "clean",
    base: {
      repo: {
        id: 501,
        owner: { login: owner },
        name: repo,
        full_name: `${owner}/${repo}`,
        clone_url: `https://github.com/${owner}/${repo}.git`,
        html_url: `https://github.com/${owner}/${repo}`,
      },
      ref: "main",
      sha: "sha-base",
    },
    head: { sha: "sha-1", ref: "feature" },
    user: { login: "alice", name: "Alice", avatar_url: "" },
    ...overrides,
  };
}

export const parserPatch = {
  filename: "src/parser.ts",
  patch: "@@ -12 +12 @@\n-before\n+after",
  additions: 1,
  deletions: 1,
};

export function createFetchStub({
  searchItems = [] as unknown[],
  prsByNumber = {} as Record<number, unknown>,
  checkRunsByRef = {} as Record<string, unknown[]>,
  combinedStatusByRef = {} as Record<string, unknown>,
  graphQLResponse = undefined as (() => unknown) | undefined,
  branches = [] as Array<{ name: string }>,
} = {}) {
  return vi.fn(async (url: unknown, options?: unknown) => {
    const href = String(url);
    if (href.endsWith("/graphql") && graphQLResponse) return jsonOk(graphQLResponse());
    if (href.endsWith("/user")) return jsonOk({ id: 7, login: connection.currentUserLogin });
    if (href.endsWith("/pulls") && (options as { method?: string } | undefined)?.method === "POST") {
      return jsonOk({
        number: 43,
        id: 743,
        html_url: "https://github.com/acme/web/pull/43",
        title: "Create PR",
        state: "open",
        draft: false,
        head: { ref: "feature/audit", repo: { full_name: "acme/web" } },
        base: { ref: "main", repo: { full_name: "acme/web" } },
      });
    }
    if (href.includes("/search/issues")) {
      return jsonOk({ items: searchItems });
    }
    if (/\/repos\/[^/]+\/[^/]+\/branches/.test(href)) {
      return jsonOk(branches);
    }
    if (href.includes("/requested_reviewers")) {
      return jsonOk({ users: [], teams: [] });
    }
    if (/\/pulls\/\d+\/reviews/.test(href)) {
      const request = options as RequestInit | undefined;
      if (request?.method === "POST") {
        const { body, commit_id, event } = JSON.parse(String(request.body));
        const states: Record<string, string> = {
          APPROVE: "APPROVED",
          COMMENT: "COMMENTED",
          REQUEST_CHANGES: "CHANGES_REQUESTED",
        };
        return jsonOk({
          id: 8,
          state: states[event],
          body,
          commit_id,
          user: { id: 7 },
          pull_request_url: href.replace(/\/reviews$/, ""),
        });
      }
      return jsonOk([]);
    }
    if (href.endsWith("/pulls/comments/777")) {
      return jsonOk({
        id: 777,
        pull_request_url: "https://api.github.com/repos/acme/web/pulls/42",
        path: "src/parser.ts",
      });
    }
    if (/\/pulls\/\d+\/comments/.test(href)) {
      const request = options as RequestInit | undefined;
      if (request?.method === "POST" && href.endsWith("/comments")) {
        return jsonOk({
          id: 501,
          user: { id: 7 },
          ...JSON.parse(String(request.body)),
          pull_request_url: href.replace(/\/comments$/, ""),
        });
      }
      return jsonOk([]);
    }
    if (/\/issues\/\d+\/comments/.test(href)) {
      const request = options as RequestInit | undefined;
      if (request?.method === "POST") {
        return jsonOk({
          id: 501,
          user: { id: 7 },
          ...JSON.parse(String(request.body)),
          issue_url: href.replace(/\/comments$/, ""),
        });
      }
      return jsonOk([]);
    }
    if (/\/pulls\/\d+\/files/.test(href)) {
      return jsonOk([parserPatch]);
    }
    const checkRunsMatch = href.match(/\/commits\/([^/]+)\/check-runs/);
    if (checkRunsMatch) {
      return jsonOk({ check_runs: checkRunsByRef[checkRunsMatch[1]] || [] });
    }
    const statusMatch = href.match(/\/commits\/([^/]+)\/status/);
    if (statusMatch) {
      return jsonOk(combinedStatusByRef[statusMatch[1]] || { statuses: [] });
    }
    const prMatch = href.match(/\/pulls\/(\d+)(?:\?|$)/);
    if (prMatch) {
      const number = Number(prMatch[1]);
      const pr = prsByNumber[number];
      if (!pr) throw new Error(`No PR mock for #${number}`);
      return jsonOk(pr);
    }
    throw new Error(`Unexpected URL: ${href}`);
  });
}

export function createManager({
  secrets = { "cred:gh-main": "ghp-token" },
  trackedPullRequests = {},
  fetchOverrides = {},
  auditLogStore,
  wantsAutomationChecks,
  onReviewActivity,
  onAutomationChecks,
  wantsAutomationClosure,
  onAutomationClosure,
  now = () => new Date("2026-03-17T10:00:00.000Z").getTime(),
}: {
  secrets?: Record<string, string>;
  trackedPullRequests?: Record<string, unknown>;
  fetchOverrides?: Parameters<typeof createFetchStub>[0];
  auditLogStore?: { logEntry(entry: Record<string, unknown>): void };
  wantsAutomationChecks?: (summary: Record<string, unknown>) => boolean;
  onReviewActivity?: NonNullable<ConstructorParameters<typeof GitHubManager>[0]>["onReviewActivity"];
  onAutomationChecks?: NonNullable<ConstructorParameters<typeof GitHubManager>[0]>["onAutomationChecks"];
  wantsAutomationClosure?: NonNullable<ConstructorParameters<typeof GitHubManager>[0]>["wantsAutomationClosure"];
  onAutomationClosure?: NonNullable<ConstructorParameters<typeof GitHubManager>[0]>["onAutomationClosure"];
  now?: () => number;
} = {}) {
  const reviewStore = createReviewStore({ trackedPullRequests });
  const fetchImpl = createFetchStub(fetchOverrides);
  const manager = new GitHubManager({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    credentialStore: createCredentialStore(secrets) as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    reviewStore: reviewStore as any,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    execFileTextImpl: vi.fn().mockResolvedValue({ stdout: "", stderr: "" }),
    auditLogStore,
    wantsAutomationChecks,
    onReviewActivity,
    onAutomationChecks,
    wantsAutomationClosure,
    onAutomationClosure,
    now,
  });
  manager.supportsGitConfigEnv = async () => true;
  return { manager, fetchImpl, reviewStore };
}

export const connection = {
  id: "gh-main",
  label: "Acme",
  hostUrl: "https://github.com",
  currentUserLogin: "alice",
  tokenRef: "cred:gh-main",
  enabled: true,
};
