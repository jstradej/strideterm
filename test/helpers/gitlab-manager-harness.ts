/**
 * Shared set-up for the GitLabManager tests: a connection, an in-memory review store and a routing fetch stub
 * pre-loaded with the docs-derived fixtures of `test/fixtures/gitlab-api` (MR !12 of project 3, user 42 is a reviewer).
 */
import { vi } from "vitest";
import { GitLabManager } from "../../electron/backend/gitlab-manager.js";
import { createProviderFetchStub, loadGitLabFixture, type StubRoute } from "./provider-fetch-stub.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
export const HOST = "https://gitlab.example.com";
export const API = `${HOST}/api/v4`;
export const HEAD = "a".repeat(40);
export const TOKEN = "glpat-fake-test-token";

export const fixture = <T = any>(name: string): T => structuredClone(loadGitLabFixture<T>(name));

export function makeConnection(overrides: Record<string, unknown> = {}) {
  return {
    id: "c1",
    label: "Work GitLab",
    enabled: true,
    hostUrl: HOST,
    tokenRef: "cred:c1",
    profileId: "p1",
    currentUserId: "42",
    currentUserLogin: "jane.doe",
    projectFilters: [] as string[],
    capabilities: {
      requestChanges: "yes",
      autoMergeParam: "auto_merge",
      cancelAutoMerge: "legacy",
      approvalState: "no",
    },
    server: { version: "18.1.1" },
    ...overrides,
  } as any;
}

export function createReviewStore(initial: { tracked?: Record<string, any> } = {}) {
  const state = {
    trackedPullRequests: initial.tracked || ({} as Record<string, any>),
    connections: {} as Record<string, any>,
  };
  return {
    state,
    getState: () => state,
    getTrackedPullRequest: (key: string) => state.trackedPullRequests[key] || null,
    upsertTrackedPullRequest: vi.fn(
      async (
        key: string,
        patch: Record<string, unknown>,
        assertCurrent?: (current: Record<string, unknown> | undefined) => void,
      ) => {
        assertCurrent?.(state.trackedPullRequests[key]);
        state.trackedPullRequests[key] = { ...(state.trackedPullRequests[key] || {}), ...patch };
      },
    ),
    upsertConnectionState: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      state.connections[id] = { ...(state.connections[id] || {}), ...patch };
    }),
  };
}

/** Routes for one MR (project 3, iid 12). Pass `list` to change what the three inbox queries return. */
export function mrRoutes(
  opts: { list?: any[]; reviewerList?: any[]; mr?: any; discussions?: any[]; jobs?: any[] } = {},
): StubRoute[] {
  const mr = opts.mr ?? fixture("merge-request");
  const reviewerList = opts.reviewerList ?? opts.list ?? [fixture<any[]>("merge-request-list")[0]];
  return [
    { method: "GET", match: /\/merge_requests\?.*scope=created_by_me/, respond: { json: opts.list ? opts.list : [] } },
    { method: "GET", match: /\/merge_requests\?.*scope=assigned_to_me/, respond: { json: [] } },
    { method: "GET", match: /\/api\/v4\/merge_requests\?.*reviewer_id=42/, respond: { json: reviewerList } },
    { method: "GET", match: /\/projects\/3\/merge_requests\/12\/reviewers/, respond: { json: fixture("reviewers") } },
    { method: "GET", match: /\/projects\/3\/merge_requests\/12\/approvals/, respond: { json: fixture("approvals") } },
    {
      method: "GET",
      match: /\/projects\/3\/merge_requests\/12\/discussions/,
      respond: { json: opts.discussions ?? fixture("discussions") },
    },
    { method: "GET", match: /\/projects\/3\/merge_requests\/12\/versions$/, respond: { json: fixture("versions") } },
    { method: "GET", match: /\/projects\/3\/merge_requests\/12\/diffs/, respond: { json: fixture("diffs") } },
    {
      method: "GET",
      match: /\/projects\/3\/merge_requests\/12\/pipelines/,
      respond: { json: fixture("pipelines-mr") },
    },
    { method: "GET", match: /\/projects\/3\/merge_requests\/12(\?|$)/, respond: { json: mr } },
    {
      method: "GET",
      match: /\/projects\/3\/pipelines\/77\/jobs/,
      respond: { json: opts.jobs ?? fixture("pipeline-jobs") },
    },
    { method: "GET", match: /\/projects\/3\/pipelines\/77(\?|$)/, respond: { json: fixture("pipeline") } },
    {
      method: "GET",
      match: /\/projects\/3\/repository\/commits\/[^/]+\/statuses/,
      respond: { json: fixture("commit-statuses") },
    },
    { method: "GET", match: /\/projects\/3$/, respond: { json: fixture("project") } },
  ];
}

export function createHarness(
  opts: {
    routes?: StubRoute[];
    connection?: any;
    tracked?: Record<string, any>;
    bridge?: boolean;
    hydrationBudget?: number;
    onReviewActivity?: (events: any[], at: string) => void;
    exec?: ReturnType<typeof vi.fn>;
    now?: () => number;
    wantsAutomationChecks?: (summary: any) => boolean;
    onAutomationChecks?: (summary: any, at: string) => void;
    onCapabilitiesProbed?: (connectionId: string, capabilities: any) => void | Promise<void>;
    auditLogStore?: { logEntry: (entry: any) => void };
  } = {},
) {
  const stub = createProviderFetchStub(opts.routes ?? mrRoutes());
  const store = createReviewStore({ tracked: opts.tracked });
  const bridge = opts.bridge === false ? null : { syncPullRequest: vi.fn(async () => {}) };
  const exec = opts.exec ?? vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
  const connection = opts.connection ?? makeConnection();
  const manager = new GitLabManager({
    credentialStore: { getSecret: (ref: string) => (ref === "cred:c1" ? TOKEN : "") } as any,
    reviewStore: store as any,
    reviewBridgeStore: bridge as any,
    fetchImpl: stub.fetch,
    execFileTextImpl: exec as any,
    now: opts.now ?? (() => Date.parse("2026-12-07T10:00:00.000Z")),
    onReviewActivity: opts.onReviewActivity as any,
    hydrationBudget: opts.hydrationBudget,
    wantsAutomationChecks: opts.wantsAutomationChecks,
    onAutomationChecks: opts.onAutomationChecks,
    onCapabilitiesProbed: opts.onCapabilitiesProbed,
    auditLogStore: opts.auditLogStore as any,
  });
  /** Makes the connection known without a sync (what a prior poll would have done). */
  const seedConnection = () => manager.setSnapshot({ ...manager.snapshot, connections: [connection] as any });
  const sync = (extra: Record<string, unknown> = {}) =>
    manager.sync({ connections: [connection], workspaces: [], activeProfileId: "p1", ...extra } as any);
  return { manager, stub, store, bridge, exec, connection, seedConnection, sync };
}
