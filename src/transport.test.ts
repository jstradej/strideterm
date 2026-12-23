/**
 * Verifies that the remote transport routes profile/workspace/session
 * activations to the correct /api/remote-client/* endpoints.
 */
import { describe, it, expect, vi, beforeEach, afterEach, test } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { nextTick, reactive } from "vue";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRemoteTransport, createTransport } from "./transport.js";
import {
  attachmentReadSchema,
  attachmentTransferSchema,
  attachmentUploadBeginSchema,
  attachmentUploadChunkSchema,
} from "../electron/shared/attachment-upload.js";
import { useAppStore } from "./stores/app.js";
import { useGitUiStore } from "./stores/git-ui.js";

interface MockWebSocketEvent {
  code?: number;
  reason?: string;
  data?: string;
}

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  private handlers = new Map<string, Set<(event: MockWebSocketEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  static instances: MockWebSocket[] = [];

  addEventListener(type: string, handler: (event: MockWebSocketEvent) => void) {
    const handlers = this.handlers.get(type) || new Set<(event: MockWebSocketEvent) => void>();
    handlers.add(handler);
    this.handlers.set(type, handlers);
  }

  send(data: string) {
    this.sent.push(data);
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.emit("open", {});
  }

  close(code = 1006, reason = "") {
    this.readyState = MockWebSocket.CLOSED;
    this.emit("close", { code, reason });
  }

  message(payload: unknown) {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  rawMessage(data: string) {
    this.emit("message", { data });
  }

  private emit(type: string, event: MockWebSocketEvent) {
    for (const handler of this.handlers.get(type) || []) handler(event);
  }
}

const createdRemoteBridges: Array<{ suspend?: () => void }> = [];

function makeRemoteTransport() {
  const transport = createRemoteTransport();
  const bridge = (window as unknown as { __stridetermRemote?: { suspend?: () => void } }).__stridetermRemote;
  if (bridge) createdRemoteBridges.push(bridge);
  return transport;
}

afterEach(() => {
  // Every transport test shares this module's jsdom window. Keep transports created in every
  // describe from reacting to later tests' mocked visibility/focus events or fake timers.
  for (const bridge of createdRemoteBridges) bridge.suspend?.();
  createdRemoteBridges.length = 0;
});

function redirectedResponse(body: BodyInit, url: string, init: ResponseInit = {}): Response {
  const response = new Response(body, init);
  Object.defineProperties(response, {
    redirected: { value: true },
    url: { value: url },
  });
  return response;
}

describe("remote transport endpoint routing", () => {
  let originalFetch: typeof globalThis.fetch;
  let originalWebSocket: typeof globalThis.WebSocket;
  const capturedUrls: string[] = [];
  const capturedBodies: unknown[] = [];

  beforeEach(() => {
    capturedUrls.length = 0;
    capturedBodies.length = 0;
    MockWebSocket.instances.length = 0;
    originalFetch = globalThis.fetch;
    originalWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrls.push(String(url));
      try {
        capturedBodies.push(JSON.parse(String(init?.body || "{}")));
      } catch {
        capturedBodies.push({});
      }
      return {
        ok: true,
        json: async () => ({}),
      } as Response;
    });
  });

  afterEach(() => {
    // A transport is never disposed: it keeps its visibilitychange/pageshow/focus listeners for the
    // life of the page, and in a test file that is ONE page. So a transport left awake with an open
    // socket answers the events a LATER test dispatches — using that test's fetch mock. That is how
    // one test's 401 became another test's second `session-lost` report, and it made the file's
    // outcome depend on which tests happened to leave a socket open. Suspending is the closest thing
    // to disposal the bridge offers, and it is enough: a suspended transport ignores all three events.
    for (const bridge of createdRemoteBridges) bridge.suspend?.();
    createdRemoteBridges.length = 0;
    delete (window as unknown as Record<string, unknown>).StridetermHost;
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
    vi.useRealTimers();
  });

  it("tells the native host only after the callable remote bridge is installed", () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };

    makeRemoteTransport();

    expect(
      typeof (window as unknown as { __stridetermRemote?: { selectTarget?: unknown } }).__stridetermRemote
        ?.selectTarget,
    ).toBe("function");
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      type: "bridge-ready",
      terminalReadyProtocol: 1,
    });
  });

  it("maps provider usage for the paired mobile host and exposes no account management", async () => {
    (window as unknown as Record<string, unknown>).StridetermHost = {};
    const transport = makeRemoteTransport() as unknown as Record<string, unknown>;
    expect(typeof transport.readAgentUsage).toBe("function");
    expect(transport.addUsageAccountProfile).toBeUndefined();
    expect(transport.removeUsageAccountProfile).toBeUndefined();
    for (const method of [
      "updateAgentUsageSettings",
      "listUsageHistorySeries",
      "queryUsageHistory",
      "openUsageHistory",
    ]) {
      expect(transport[method]).toBeUndefined();
    }

    await (transport.readAgentUsage as (sessionId?: string) => Promise<unknown>)("workspace:gemini-panel");
    expect(capturedUrls.at(-1)).toBe("/api/agent-usage/read");
    expect(capturedBodies.at(-1)).toEqual({ sessionId: "workspace:gemini-panel" });
  });

  it("forwards the expected alert identity with a remote terminal clear", async () => {
    const transport = makeRemoteTransport();
    await transport.clearAlertForSession!("workspace:shell", {
      dismissed: true,
      expectedAlertId: "alert-old",
    });

    expect(capturedUrls.at(-1)).toBe("/api/attention/clear-session");
    expect(capturedBodies.at(-1)).toEqual({
      sessionId: "workspace:shell",
      dismissed: true,
      expectedAlertId: "alert-old",
    });
  });

  it("maps provider usage for a browser guest without account management", async () => {
    const transport = makeRemoteTransport() as unknown as Record<string, unknown>;
    expect(typeof transport.readAgentUsage).toBe("function");
    expect(transport.addUsageAccountProfile).toBeUndefined();
    expect(transport.removeUsageAccountProfile).toBeUndefined();
    for (const method of [
      "updateAgentUsageSettings",
      "listUsageHistorySeries",
      "queryUsageHistory",
      "openUsageHistory",
    ]) {
      expect(transport[method]).toBeUndefined();
    }

    await (transport.readAgentUsage as () => Promise<unknown>)();
    expect(capturedUrls.at(-1)).toBe("/api/agent-usage/read");
    expect(capturedBodies.at(-1)).toEqual({});
  });

  it("preserves Jira cache and board filter options through remote API payloads", async () => {
    const transport = makeRemoteTransport();
    const boardPayload = {
      connectionId: "jira-a",
      boardId: 7,
      mode: "issues" as const,
      cursor: "100",
      quickFilterIds: [12],
      assignee: { kind: "user" as const, id: "acct-1" },
      cacheOnly: true,
    };
    await transport.ensureJiraWorkspace?.();
    await transport.getJiraBoardView?.(boardPayload);
    await transport.getJiraIssue?.({ connectionId: "jira-a", issueId: "OPS-2", forceRefresh: true });
    await transport.listJiraBoardQuickFilters?.({ connectionId: "jira-a", boardId: 7, cacheOnly: true });
    await transport.searchJiraUsers?.({ connectionId: "jira-a", query: "ali", limit: 10 });

    expect(capturedUrls.map((url) => new URL(url, "http://localhost").pathname)).toEqual([
      "/api/jira/ensure-workspace",
      "/api/jira/board-view",
      "/api/jira/issue",
      "/api/jira/board-quick-filters",
      "/api/jira/users/search",
    ]);
    expect(capturedBodies).toEqual([
      {},
      boardPayload,
      { connectionId: "jira-a", issueId: "OPS-2", forceRefresh: true },
      { connectionId: "jira-a", boardId: 7, cacheOnly: true },
      { connectionId: "jira-a", query: "ali", limit: 10 },
    ]);
  });

  it("posts GitHub PR action proposals and explains an older host's missing route", async () => {
    const transport = makeRemoteTransport();
    const input = { workspaceId: "ws-review", prKey: "github:42", action: "enqueue_merge" } as const;
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(Response.json({ proposed: true }));
    await expect(transport.prepareReviewPrAction?.(input)).resolves.toEqual({ proposed: true });
    expect(globalThis.fetch).toHaveBeenLastCalledWith(
      "/api/review-pr-action/prepare",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(input),
        headers: expect.objectContaining({
          "X-Strideterm-Capabilities": expect.stringContaining("review-pr-merge-methods-v1"),
        }),
      }),
    );
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(Response.json({ error: "Not found" }, { status: 404 }));
    await expect(transport.prepareReviewPrAction?.(input)).rejects.toThrow(
      "The connected host does not support preparing pull request actions.",
    );
  });

  it("routes the installation note to its own endpoints", async () => {
    const transport = makeRemoteTransport();
    await transport.getInstallationNote?.();
    await transport.saveInstallationNote?.({ text: "Note", expectedRevision: 0 });
    await transport.undoInstallationNote?.({ expectedRevision: 1 });
    expect(capturedUrls.map((url) => new URL(url, "http://localhost").pathname)).toEqual([
      "/api/sidebar-notes/installation/get",
      "/api/sidebar-notes/installation/save",
      "/api/sidebar-notes/installation/undo",
    ]);
    expect(capturedBodies).toEqual([{}, { text: "Note", expectedRevision: 0 }, { expectedRevision: 1 }]);
  });

  it("routes Jira issue writes to the remote preview/execute endpoints and keeps attachments desktop-only", async () => {
    const transport = makeRemoteTransport();
    const ref = { connectionId: "jira-a", issueId: "1", issueKey: "OPS-1" };
    const confirmation = { token: "t", intent: "User confirmed note", preview: "Hi" };
    await transport.listJiraTransitions?.({ ref });
    await transport.previewJiraWrite?.({ action: "comment", ref, body: "Hi", intent: "User confirmed note" });
    await transport.executeJiraWrite?.({ action: "comment", ref, body: "Hi", confirmation });
    await transport.getJiraWriteHistory?.({ connectionId: "jira-a" });
    await transport.reconcileJiraWrite?.("journal-1");

    expect(capturedUrls.map((url) => new URL(url, "http://localhost").pathname)).toEqual([
      "/api/jira/transitions",
      "/api/jira/write/preview",
      "/api/jira/write/execute",
      "/api/jira/write/history",
      "/api/jira/write/reconcile",
    ]);
    expect(capturedBodies[4]).toEqual({ journalId: "journal-1" });
    expect(transport.uploadJiraIssueAttachment).toBeUndefined();
    expect(transport.saveJiraIssueAttachment).toBeUndefined();
  });

  it("routes Jira workspace-view APIs to the matching HTTP endpoints and returns view snapshots", async () => {
    const state = {
      workspaceId: "jira-ws",
      profileId: "p1",
      views: [{ viewId: "issues", kind: "issues", title: "Issues" }],
      activeViewId: "issues",
      syncByViewId: {},
    };
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrls.push(String(url));
      capturedBodies.push(JSON.parse(String(init?.body || "{}")));
      return { ok: true, json: async () => state } as Response;
    });
    const transport = makeRemoteTransport();
    const view = {
      kind: "board" as const,
      connectionId: "jira-a",
      boardId: 7,
      boardName: "Platform",
      title: "Platform Sprint",
      mode: "sprints" as const,
      sprintId: 12,
      quickFilterIds: [4],
      assignee: { kind: "user" as const, id: "account-1" },
      doneWithinDays: null,
    };
    const results = await Promise.all([
      transport.getJiraWorkspaceViews?.({ workspaceId: "jira-ws" }),
      transport.saveJiraWorkspaceView?.({ workspaceId: "jira-ws", view }),
      transport.renameJiraWorkspaceView?.({ workspaceId: "jira-ws", viewId: "saved-opaque", title: "Platform" }),
      transport.reorderJiraWorkspaceViews?.({ workspaceId: "jira-ws", viewIds: ["saved-opaque"] }),
      transport.removeJiraWorkspaceView?.({ workspaceId: "jira-ws", viewId: "saved-opaque" }),
      transport.setJiraWorkspaceActiveView?.({ workspaceId: "jira-ws", viewId: "saved-opaque" }),
      transport.refreshJiraWorkspaceViews?.({ workspaceId: "jira-ws", viewId: "saved-opaque" }),
    ]);

    expect(capturedUrls.map((url) => new URL(url, "http://localhost").pathname)).toEqual([
      "/api/jira/workspace-views/get",
      "/api/jira/workspace-views/save",
      "/api/jira/workspace-views/rename",
      "/api/jira/workspace-views/reorder",
      "/api/jira/workspace-views/remove",
      "/api/jira/workspace-views/active",
      "/api/jira/workspace-views/refresh",
    ]);
    expect(capturedBodies).toEqual([
      { workspaceId: "jira-ws" },
      { workspaceId: "jira-ws", view },
      { workspaceId: "jira-ws", viewId: "saved-opaque", title: "Platform" },
      { workspaceId: "jira-ws", viewIds: ["saved-opaque"] },
      { workspaceId: "jira-ws", viewId: "saved-opaque" },
      { workspaceId: "jira-ws", viewId: "saved-opaque" },
      { workspaceId: "jira-ws", viewId: "saved-opaque" },
    ]);
    expect(results).toEqual([state, state, state, state, state, state, state]);
    expect(results.every((result) => result === state)).toBe(true);
  });

  it("routes personal Jira history and preserves cached search refresh options", async () => {
    const transport = makeRemoteTransport();
    const ref = { provider: "jira" as const, connectionId: "jira-a", issueId: "42", issueKey: "OPS-42" };
    const search = {
      connectionId: "jira-a",
      jql: 'text ~ "Cache"',
      cacheOnly: true,
      refreshInBackground: true,
      projectKeys: ["OPS"],
    };
    await transport.buildJiraOwnIssuesQuery?.({
      connectionId: "jira-a",
      baseJql: "statusCategory != Done",
      personalScope: "all",
      projectKeys: ["OPS"],
    });
    await transport.getJiraWorkspaceProjectScope?.({ workspaceId: "jira-ws", connectionId: "jira-a" });
    await transport.setJiraWorkspaceProjectScope?.({
      workspaceId: "jira-ws",
      connectionId: "jira-a",
      projectKeys: [],
    });
    await transport.verifyJiraOwnIdentity?.({ connectionId: "jira-a", userId: "alice" });
    await transport.setJiraOwnIdentity?.({ connectionId: "jira-a", userId: "alice" });
    await transport.getJiraRecentSearches?.({ connectionId: "jira-a", limit: 10 });
    await transport.rememberJiraSearch?.({ connectionId: "jira-a", jql: search.jql, label: "Cache work" });
    await transport.getJiraRecentIssues?.({ connectionId: "jira-a", limit: 10 });
    await transport.rememberJiraIssueViewed?.({ ref });
    await transport.listJiraProjects?.("jira-a");
    await transport.searchJiraIssues?.(search);
    expect(capturedUrls.map((url) => new URL(url, "http://localhost").pathname)).toEqual([
      "/api/jira/own-issues-query",
      "/api/jira/workspace-project-scope/get",
      "/api/jira/workspace-project-scope/set",
      "/api/jira/own-identity/verify",
      "/api/jira/own-identity/set",
      "/api/jira/recent-searches",
      "/api/jira/recent-searches/remember",
      "/api/jira/recent-issues",
      "/api/jira/recent-issues/viewed",
      "/api/jira/projects",
      "/api/jira/search",
    ]);
    expect(capturedBodies).toEqual([
      { connectionId: "jira-a", baseJql: "statusCategory != Done", personalScope: "all", projectKeys: ["OPS"] },
      { workspaceId: "jira-ws", connectionId: "jira-a" },
      { workspaceId: "jira-ws", connectionId: "jira-a", projectKeys: [] },
      { connectionId: "jira-a", userId: "alice" },
      { connectionId: "jira-a", userId: "alice" },
      { connectionId: "jira-a", limit: 10 },
      { connectionId: "jira-a", jql: search.jql, label: "Cache work" },
      { connectionId: "jira-a", limit: 10 },
      { ref },
      { connectionId: "jira-a" },
      search,
    ]);
  });

  it("sets host visibility only for a native host and dispatches the visibility event", () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    makeRemoteTransport();
    const received: Array<{ visible: unknown; handled: boolean }> = [];
    const handler = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      detail.handled = true;
      received.push({ visible: detail.visible, handled: detail.handled });
    };
    const bridge = (window as unknown as { __stridetermRemote: { setHostVisible(value: unknown): boolean } })
      .__stridetermRemote;

    expect(bridge.setHostVisible(false)).toBe(false);
    window.addEventListener("strideterm:host-visibility", handler);
    expect(bridge.setHostVisible(false)).toBe(true);
    expect(bridge.setHostVisible("false")).toBe(false);
    expect(received).toEqual([{ visible: false, handled: true }]);
    window.removeEventListener("strideterm:host-visibility", handler);
    expect(bridge.setHostVisible(true)).toBe(false);
  });

  it("does not expose host visibility control in a plain browser", () => {
    makeRemoteTransport();
    const bridge = (window as unknown as { __stridetermRemote: { setHostVisible(value: unknown): boolean } })
      .__stridetermRemote;
    expect(bridge.setHostVisible(false)).toBe(false);
  });

  it("activateProfile calls /api/remote-client/profile/activate with profileId", async () => {
    const transport = makeRemoteTransport();
    await transport.activateProfile!("p1").catch(() => {});
    expect(capturedUrls.some((u) => u.includes("/api/remote-client/profile/activate"))).toBe(true);
    expect(capturedBodies.some((b) => (b as { profileId?: string }).profileId === "p1")).toBe(true);
  });

  it("startPullRequestReview uses the profile-bound review endpoint with an idempotency key", async () => {
    const transport = makeRemoteTransport();
    const payload = { provider: "github" as const, prKey: "repo:17", idempotencyKey: "retry-key" };
    await transport.startPullRequestReview!(payload);
    expect(capturedUrls.some((url) => url.endsWith("/api/review/start"))).toBe(true);
    expect(capturedBodies).toContainEqual(payload);
  });

  it("maps every GitLab method to its /api/gitlab route, connection CRUD included (parity with GitHub)", async () => {
    const transport = makeRemoteTransport() as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const calls: Array<[string, unknown[], string]> = [
      ["verifyGitLabConnection", [{ hostUrl: "https://gitlab.com" }], "/api/gitlab/verify-connection"],
      ["saveGitLabConnection", [{ hostUrl: "https://gitlab.com" }], "/api/gitlab/save-connection"],
      ["deleteGitLabConnection", ["gl-1"], "/api/gitlab/delete-connection"],
      ["refreshGitLab", [], "/api/gitlab/refresh"],
      ["queryGitLabAuditLog", [{}], "/api/gitlab/audit-log/query"],
      ["getGitLabAuditStats", [{}], "/api/gitlab/audit-log/stats"],
      ["markGitLabPullRequestSeen", ["gl-1:2:3"], "/api/gitlab/pull-request/seen"],
      ["openGitLabPullRequest", [{ prKey: "gl-1:2:3" }], "/api/gitlab/pull-request/open"],
      ["openGitLabPullRequestByReference", [{ reference: "g/p!3" }], "/api/gitlab/pull-request/open-by-reference"],
      ["searchGitLabMergeRequests", [{ connectionId: "gl-1", query: "merge" }], "/api/gitlab/pull-request-search"],
      ["lookupGitLabMergeRequest", [{ connectionId: "gl-1", reference: "g/p!3" }], "/api/gitlab/pull-request-lookup"],
      ["commentGitLabPullRequest", [{ kind: "general" }], "/api/gitlab/pull-request/comment"],
      ["updateGitLabThreadStatus", [{}], "/api/gitlab/pull-request/thread-status"],
      ["setGitLabReviewDecision", [{}], "/api/gitlab/pull-request/review-decision"],
      ["rerunGitLabCheck", ["gl-1:2:3", { kind: "job" }], "/api/gitlab/rerun-check"],
      ["cancelGitLabCheck", ["gl-1:2:3", { kind: "job" }], "/api/gitlab/cancel-check"],
      ["gitlabListRemoteBranches", [{}], "/api/gitlab/list-remote-branches"],
      ["gitlabCreatePullRequest", [{}], "/api/gitlab/create-pull-request"],
      ["gitlabQuickFixListRepos", [{}], "/api/gitlab/quickfix/list-repos"],
      ["gitlabQuickFixListBranches", [{}], "/api/gitlab/quickfix/list-branches"],
      ["gitlabQuickFixCreate", [{}], "/api/gitlab/quickfix/create"],
      ["listGitLabIssueProjects", [{ connectionId: "gl-1" }], "/api/gitlab/issues/projects"],
      ["listGitLabIssueAssignees", [{ connectionId: "gl-1", projectId: 2 }], "/api/gitlab/issues/assignees"],
      ["searchGitLabIssues", [{ connectionId: "gl-1", projectId: 2 }], "/api/gitlab/issues/search"],
      ["getGitLabIssueDetail", [{ connectionId: "gl-1", projectId: 2, iid: 3 }], "/api/gitlab/issues/detail"],
      ["gitProviderForRemote", [{ remoteUrl: "https://gitlab.com/g/p.git" }], "/api/git/provider-for-remote"],
    ];
    for (const [method, args, route] of calls) {
      expect(transport[method], method).toBeTypeOf("function");
      capturedUrls.length = 0;
      await transport[method]!(...args).catch(() => {});
      expect(capturedUrls.at(-1), method).toBe(route);
    }
  });

  it("reads a GitLab job log through the GET detail route", async () => {
    const transport = makeRemoteTransport() as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    await transport.readGitLabJobLog!({ prKey: "gl-1:2:3", jobId: 77, projectId: 2 }).catch(() => {});
    expect(capturedUrls.at(-1)).toBe("/api/gitlab/job-log?prKey=gl-1%3A2%3A3&jobId=77&projectId=2");
  });

  it("fetches GitLab inbox and PR detail resources from their detail endpoints", async () => {
    const transport = makeRemoteTransport();
    await transport.fetchResourceDetail!("gitlab-inbox").catch(() => {});
    expect(capturedUrls.at(-1)).toBe("/api/gitlab/inbox");
    await transport.fetchResourceDetail!("gitlab-pr:gl-1:2:3").catch(() => {});
    expect(capturedUrls.at(-1)).toBe("/api/gitlab/pull-request-detail?prKey=gl-1%3A2%3A3");
  });

  it("native profile selection reuses the socket and reports the confirmed selection", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const payload = { remoteClient: { profileId: "other", activeWorkspaceId: "workspace-other" } };
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => payload }) as Response);
    const transport = makeRemoteTransport();
    const updated = vi.fn();
    transport.onStateUpdated(updated);
    const socketCount = MockWebSocket.instances.length;
    const bridge = (
      window as unknown as {
        __stridetermRemote: {
          selectTarget(profile: string, workspace: string | null, request: number, panelId?: string): Promise<void>;
        };
      }
    ).__stridetermRemote;
    await bridge.selectTarget("other", null, 7);
    expect(updated).toHaveBeenCalledWith(payload);
    expect(MockWebSocket.instances).toHaveLength(socketCount);
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      type: "selection-changed",
      profileId: "other",
      workspaceId: "workspace-other",
    });
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      type: "selection-result",
      requestId: 7,
      ok: true,
    });
  });

  it("does not let a late target response replace the newer native selection", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const baseline = { coreRevision: 1, remoteClient: { profileId: "p", activeWorkspaceId: "ws-start" } };
    const payloadA = { coreRevision: 4, remoteClient: { profileId: "p", activeWorkspaceId: "ws-a" } };
    const payloadB = { coreRevision: 3, remoteClient: { profileId: "p", activeWorkspaceId: "ws-b" } };
    let finishA!: () => void;
    let finishB!: () => void;
    let startedA!: () => void;
    let startedB!: () => void;
    const aStarted = new Promise<void>((resolve) => (startedA = resolve));
    const bStarted = new Promise<void>((resolve) => (startedB = resolve));
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url) === "/api/state") return { ok: true, json: async () => baseline } as Response;
      const request = JSON.parse(String(init?.body || "{}")) as { workspaceId?: string };
      if (request.workspaceId === "ws-a") {
        startedA();
        await new Promise<void>((resolve) => (finishA = resolve));
        return { ok: true, json: async () => payloadA } as Response;
      }
      if (request.workspaceId === "ws-b") {
        startedB();
        await new Promise<void>((resolve) => (finishB = resolve));
      }
      return { ok: true, json: async () => payloadB } as Response;
    });
    const transport = makeRemoteTransport();
    await transport.getState();
    const panelActivations: string[] = [];
    window.addEventListener(
      "strideterm:remote-select-panel",
      ((event: CustomEvent<{ panelId: string; handled: boolean; resolve: () => void }>) => {
        event.detail.handled = true;
        panelActivations.push(event.detail.panelId);
        event.detail.resolve();
      }) as EventListener,
      { once: true },
    );
    const bridge = (
      window as unknown as {
        __stridetermRemote: {
          selectTarget: (...args: [string, string, number, string?]) => Promise<void>;
          cancelTargetSelection: (requestId: number) => boolean;
        };
      }
    ).__stridetermRemote;

    const oldSelection = bridge.selectTarget("p", "ws-a", 41, "panel-a");
    await aStarted;
    const newSelection = bridge.selectTarget("p", "ws-b", 42, "panel-b");
    await bStarted;
    expect(bridge.cancelTargetSelection(41)).toBe(false);
    finishB();
    await newSelection;
    finishA();
    await oldSelection;

    const targets = postMessage.mock.calls
      .map(([message]) => JSON.parse(message as string))
      .filter((message) => message.type === "selection-changed");
    expect({ latestTarget: targets.at(-1), panelActivations }).toEqual({
      latestTarget: expect.objectContaining({ profileId: "p", workspaceId: "ws-b" }),
      panelActivations: ["panel-b"],
    });
  });

  it("cancels only the matching active native target request", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const baseline = { coreRevision: 1, remoteClient: { profileId: "p", activeWorkspaceId: "ws-start" } };
    const payloadA = { coreRevision: 2, remoteClient: { profileId: "p", activeWorkspaceId: "ws-a" } };
    let finishA!: () => void;
    let startedA!: () => void;
    const aStarted = new Promise<void>((resolve) => (startedA = resolve));
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url) === "/api/state") return { ok: true, json: async () => baseline } as Response;
      startedA();
      await new Promise<void>((resolve) => (finishA = resolve));
      return { ok: true, json: async () => payloadA } as Response;
    });
    const transport = makeRemoteTransport();
    await transport.getState();
    const panelActivations: string[] = [];
    const onPanelActivation = ((event: CustomEvent<{ panelId: string; handled: boolean }>) => {
      event.detail.handled = true;
      panelActivations.push(event.detail.panelId);
    }) as EventListener;
    window.addEventListener("strideterm:remote-select-panel", onPanelActivation);
    const bridge = (
      window as unknown as {
        __stridetermRemote: {
          selectTarget: (...args: [string, string, number, string?]) => Promise<void>;
          cancelTargetSelection: (requestId: number) => boolean;
        };
      }
    ).__stridetermRemote;
    const oldSelection = bridge.selectTarget("p", "ws-a", 51, "panel-a");
    await aStarted;

    expect(bridge.cancelTargetSelection(52)).toBe(false);
    expect(bridge.cancelTargetSelection(51)).toBe(true);
    expect(bridge.cancelTargetSelection(51)).toBe(false);
    finishA();
    await oldSelection;

    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message as string))).not.toContainEqual(
      expect.objectContaining({ type: "selection-changed", workspaceId: "ws-a" }),
    );
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message as string))).not.toContainEqual(
      expect.objectContaining({ type: "selection-result", requestId: 51 }),
    );
    expect(panelActivations).toEqual([]);
    window.removeEventListener("strideterm:remote-select-panel", onPanelActivation);
  });

  it("accepts a target payload with an equal core revision", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const baseline = { coreRevision: 4, remoteClient: { profileId: "p", activeWorkspaceId: "ws-start" } };
    const target = { coreRevision: 4, remoteClient: { profileId: "p", activeWorkspaceId: "ws-a" } };
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      return { ok: true, json: async () => (String(url) === "/api/state" ? baseline : target) } as Response;
    });
    const transport = makeRemoteTransport();
    await transport.getState();
    const bridge = (
      window as unknown as {
        __stridetermRemote: { selectTarget: (...args: [string, string, number]) => Promise<void> };
      }
    ).__stridetermRemote;

    await bridge.selectTarget("p", "ws-a", 44);

    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message as string))).toContainEqual({
      type: "selection-changed",
      profileId: "p",
      workspaceId: "ws-a",
    });
  });

  it("different-profile native selection activates profile and workspace in one request", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const payload = { remoteClient: { profileId: "p2", activeWorkspaceId: "workspace-p2" } };
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      calls.push(String(url));
      return { ok: true, json: async () => payload } as Response;
    });
    const transport = makeRemoteTransport();
    transport.onStateUpdated(vi.fn());
    const socket = MockWebSocket.instances.at(-1)!;
    socket.open();
    socket.message({
      type: "state:updated",
      payload: { remoteClient: { profileId: "p1" }, appState: { workspaces: [] }, coreRevision: 1 },
    });
    const bridge = (
      window as unknown as { __stridetermRemote: { selectTarget: (...args: unknown[]) => Promise<void> } }
    ).__stridetermRemote;

    await bridge.selectTarget("p2", "workspace-next", 15);

    const selectionCalls = calls.filter((url) => url.includes("/api/remote-client/"));
    expect(selectionCalls).toHaveLength(1);
    expect(selectionCalls[0]).toContain("/api/remote-client/target/activate");
  });

  it("same-profile workspace selection skips profile activation", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const calls: string[] = [];
    const payload = { remoteClient: { profileId: "p1", activeWorkspaceId: "ws-next" } };
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      calls.push(String(url));
      return { ok: true, json: async () => payload } as Response;
    });
    const transport = makeRemoteTransport();
    transport.onStateUpdated(vi.fn());
    const socket = MockWebSocket.instances.at(-1)!;
    socket.open();
    socket.message({
      type: "state:updated",
      payload: {
        remoteClient: { profileId: "p1", activeWorkspaceId: "ws-current" },
        appState: { workspaces: [] },
        coreRevision: 1,
      },
    });
    calls.length = 0;
    const bridge = (
      window as unknown as { __stridetermRemote: { selectTarget: (...args: unknown[]) => Promise<void> } }
    ).__stridetermRemote;

    await bridge.selectTarget("p1", "ws-next", 17);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("/api/remote-client/workspace/activate");
    expect(calls.some((url) => url.includes("/api/remote-client/profile/activate"))).toBe(false);
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      type: "selection-result",
      requestId: 17,
      ok: true,
    });
  });

  it("does not attempt workspace activation when cross-profile activation fails", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      calls.push(String(url));
      return { ok: false, status: 403, json: async () => ({}) } as Response;
    });
    const bridge =
      (makeRemoteTransport(),
      (
        window as unknown as {
          __stridetermRemote: { selectTarget: (...args: unknown[]) => Promise<void> };
        }
      ).__stridetermRemote);

    await bridge.selectTarget("p2", "workspace-next", 16);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("/api/remote-client/target/activate");
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      type: "selection-result",
      requestId: 16,
      ok: false,
      failurePhase: "profile-activation",
    });
  });

  it("reports an empty-profile selection with a null workspace instead of waiting for one", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const payload = { remoteClient: { profileId: "empty", activeWorkspaceId: "" } };
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrls.push(String(url));
      try {
        capturedBodies.push(JSON.parse(String(init?.body || "{}")));
      } catch {
        capturedBodies.push({});
      }
      return { ok: true, json: async () => payload } as Response;
    });
    const transport = makeRemoteTransport();
    const updated = vi.fn();
    transport.onStateUpdated(updated);
    const bridge = (
      window as unknown as {
        __stridetermRemote: {
          selectTarget(profile: string, workspace: string | null, request: number): Promise<void>;
        };
      }
    ).__stridetermRemote;

    await bridge.selectTarget("empty", null, 13);

    expect(updated).toHaveBeenCalledWith(payload);
    expect(capturedUrls).toHaveLength(1);
    expect(capturedUrls[0]).toContain("/api/remote-client/profile/activate");
    expect(capturedUrls.some((url) => url.includes("/api/remote-client/workspace/activate"))).toBe(false);
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      type: "selection-changed",
      profileId: "empty",
      workspaceId: null,
    });
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      type: "selection-result",
      requestId: 13,
      ok: true,
    });
  });

  it("reports the active panel id and title when the renderer selection changes", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const payloads = [
      {
        remoteClient: {
          id: "client-1",
          profileId: "p1",
          activeWorkspaceId: "ws1",
          activeSessionId: "ws1:panel-a",
          workspaceGrid: null,
        },
        appState: { workspaces: [{ id: "ws1", name: "Project", panels: [{ id: "panel-a", title: "Codex" }] }] },
      },
      {
        remoteClient: {
          id: "client-1",
          profileId: "p1",
          activeWorkspaceId: "ws1",
          activeSessionId: "ws1:panel-b",
          workspaceGrid: null,
        },
        appState: {
          workspaces: [{ id: "ws1", name: "Project renamed", panels: [{ id: "panel-b", title: "Shell" }] }],
        },
        // The native app names the tab as the strip does, agent topic included.
        attention: { sessions: { "ws1:panel-b": { tabTitle: { primary: "Shell", suffix: "Fix login" } } } },
      },
    ];
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => payloads.shift() }) as Response);
    const transport = makeRemoteTransport();
    transport.onStateUpdated(vi.fn());
    const bridge = (
      window as unknown as { __stridetermRemote: { selectTarget: (...args: unknown[]) => Promise<void> } }
    ).__stridetermRemote;

    await bridge.selectTarget("p1", null, 11);
    await bridge.selectTarget("p1", null, 12);

    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      type: "selection-changed",
      profileId: "p1",
      workspaceId: "ws1",
      workspaceName: "Project",
      panelId: "panel-a",
      panelName: "Codex",
    });
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      type: "selection-changed",
      profileId: "p1",
      workspaceId: "ws1",
      workspaceName: "Project renamed",
      panelId: "panel-b",
      panelName: "Shell (Fix login)",
    });
  });

  it("native selection waits for the renderer to select the requested panel", async () => {
    const postMessage = vi.fn();
    const selectPanel = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }) as Response);
    const transport = makeRemoteTransport();
    transport.onStateUpdated(vi.fn());
    window.addEventListener(
      "strideterm:remote-select-panel",
      ((event: CustomEvent<{ panelId: string; workspaceId: string; handled: boolean; resolve: () => void }>) => {
        event.detail.handled = true;
        selectPanel(event.detail);
        event.detail.resolve();
      }) as EventListener,
      { once: true },
    );
    const bridge = (
      window as unknown as {
        __stridetermRemote: {
          selectTarget(profile: string, workspace: string | null, request: number, panelId?: string): Promise<void>;
        };
      }
    ).__stridetermRemote;

    await bridge.selectTarget("other", "workspace-other", 8, "panel-codex");

    expect(selectPanel).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "other", workspaceId: "workspace-other", panelId: "panel-codex" }),
    );
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      type: "selection-result",
      requestId: 8,
      ok: true,
      profileId: "other",
      workspaceId: "workspace-other",
      panelId: "panel-codex",
    });
  });

  it("selects an exact panel in the already active target without reactivating its workspace", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const transport = makeRemoteTransport();
    const updated = vi.fn();
    transport.onStateUpdated(updated);
    const socket = MockWebSocket.instances.at(-1)!;
    socket.open();
    socket.message({
      type: "state:updated",
      payload: {
        remoteClient: { profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "ws1:other" },
        workspace: { workspace: { id: "ws1" } },
        appState: {
          workspaces: [
            {
              id: "ws1",
              name: "Project",
              panels: [
                { id: "panel-a", title: "Shell" },
                { id: "other", title: "Other" },
              ],
            },
          ],
        },
        coreRevision: 1,
      },
    });
    postMessage.mockClear();
    capturedUrls.length = 0;
    const activatedState = {
      remoteClient: { profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "ws1:panel-a" },
      workspace: { workspace: { id: "ws1" } },
      appState: {
        workspaces: [
          {
            id: "ws1",
            name: "Project",
            panels: [
              { id: "panel-a", title: "Shell" },
              { id: "other", title: "Other" },
            ],
          },
        ],
      },
      coreRevision: 2,
    };
    const selectPanel = vi.fn((detail: { handled: boolean; resolve: (state?: unknown) => void }) => {
      detail.handled = true;
      detail.resolve(activatedState);
    });
    window.addEventListener(
      "strideterm:remote-select-panel",
      ((event: CustomEvent<{ handled: boolean; resolve: (state?: unknown) => void }>) =>
        selectPanel(event.detail)) as EventListener,
      { once: true },
    );
    const bridge = (
      window as unknown as {
        __stridetermRemote: { selectTarget: (...args: [string, string, number, string?]) => Promise<void> };
      }
    ).__stridetermRemote;

    await bridge.selectTarget("p1", "ws1", 81, "panel-a");

    expect(capturedUrls).toEqual([]);
    expect(selectPanel).toHaveBeenCalledOnce();
    expect(updated).not.toHaveBeenCalledWith(undefined);
    const messages = postMessage.mock.calls.map(([message]) => JSON.parse(String(message)));
    expect(messages).toContainEqual({
      type: "selection-changed",
      profileId: "p1",
      workspaceId: "ws1",
      workspaceName: "Project",
      panelId: "panel-a",
      panelName: "Shell",
    });
    expect(
      messages.findIndex((message) => message.type === "selection-changed" && message.panelId === "panel-a"),
    ).toBeLessThan(messages.findIndex((message) => message.type === "selection-result"));
    expect(messages).toContainEqual({
      type: "selection-result",
      requestId: 81,
      ok: true,
      profileId: "p1",
      workspaceId: "ws1",
      panelId: "panel-a",
    });
  });

  it("does not report success when a warmed-target panel selection is rejected", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const transport = makeRemoteTransport();
    transport.onStateUpdated(vi.fn());
    const socket = MockWebSocket.instances.at(-1)!;
    socket.open();
    socket.message({
      type: "state:updated",
      payload: {
        remoteClient: { profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "ws1:panel-a" },
        workspace: { workspace: { id: "ws1" } },
        appState: { workspaces: [{ id: "ws1", name: "Project", panels: [{ id: "panel-a", title: "Shell" }] }] },
        coreRevision: 1,
      },
    });
    capturedUrls.length = 0;
    window.addEventListener(
      "strideterm:remote-select-panel",
      ((event: CustomEvent<{ handled: boolean; reject: (reason?: unknown) => void }>) => {
        event.detail.handled = true;
        event.detail.reject(new Error("session activation failed"));
      }) as EventListener,
      { once: true },
    );
    const bridge = (
      window as unknown as {
        __stridetermRemote: { selectTarget: (...args: [string, string, number, string?]) => Promise<void> };
      }
    ).__stridetermRemote;

    await bridge.selectTarget("p1", "ws1", 82, "panel-a");

    expect(capturedUrls).toEqual([]);
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(String(message)))).toContainEqual({
      type: "selection-result",
      requestId: 82,
      ok: false,
      failurePhase: "panel-selection",
    });
    expect(
      postMessage.mock.calls.map(([message]) => JSON.parse(String(message))).some((message) => message.ok === true),
    ).toBe(false);
  });

  it("activates the workspace when cached selection lacks its loaded workspace snapshot", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const payload = { remoteClient: { profileId: "p1", activeWorkspaceId: "ws1" } };
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      capturedUrls.push(String(url));
      return { ok: true, json: async () => payload } as Response;
    });
    const transport = makeRemoteTransport();
    transport.onStateUpdated(vi.fn());
    const socket = MockWebSocket.instances.at(-1)!;
    socket.open();
    socket.message({
      type: "state:updated",
      payload: {
        remoteClient: { profileId: "p1", activeWorkspaceId: "ws1", activeSessionId: "ws1:panel-a" },
        appState: { workspaces: [{ id: "ws1", name: "Project", panels: [{ id: "panel-a", title: "Shell" }] }] },
        coreRevision: 1,
      },
    });
    capturedUrls.length = 0;
    window.addEventListener(
      "strideterm:remote-select-panel",
      ((event: CustomEvent<{ handled: boolean; resolve: () => void }>) => {
        event.detail.handled = true;
        event.detail.resolve();
      }) as EventListener,
      { once: true },
    );
    const bridge = (
      window as unknown as {
        __stridetermRemote: { selectTarget: (...args: [string, string, number, string?]) => Promise<void> };
      }
    ).__stridetermRemote;

    await bridge.selectTarget("p1", "ws1", 83, "panel-a");

    expect(capturedUrls).toHaveLength(1);
    expect(capturedUrls[0]).toContain("/api/remote-client/workspace/activate");
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(String(message)))).toContainEqual({
      type: "selection-result",
      requestId: 83,
      ok: true,
      profileId: "p1",
      workspaceId: "ws1",
      panelId: "panel-a",
    });
  });

  it("native selection reports failure when the requested panel cannot be selected", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }) as Response);
    const transport = makeRemoteTransport();
    transport.onStateUpdated(vi.fn());
    window.addEventListener(
      "strideterm:remote-select-panel",
      ((event: CustomEvent<{ handled: boolean; reject: (reason?: unknown) => void }>) => {
        event.detail.handled = true;
        event.detail.reject(new Error("Target panel is missing"));
      }) as EventListener,
      { once: true },
    );
    const bridge = (
      window as unknown as {
        __stridetermRemote: {
          selectTarget(profile: string, workspace: string | null, request: number, panelId?: string): Promise<void>;
        };
      }
    ).__stridetermRemote;

    await bridge.selectTarget("other", "workspace-other", 9, "missing-panel");

    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      type: "selection-result",
      requestId: 9,
      ok: false,
      failurePhase: "panel-selection",
    });
  });

  it("native selection waits for the cold renderer to register its panel receiver", async () => {
    const postMessage = vi.fn();
    const selectPanel = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const payload = { remoteClient: { profileId: "other", activeWorkspaceId: "workspace-other" } };
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => payload }) as Response);
    const transport = makeRemoteTransport();
    const firstAttempt = new Promise<void>((resolve) => {
      window.addEventListener("strideterm:remote-select-panel", () => resolve(), { once: true });
    });
    const bridge = (
      window as unknown as {
        __stridetermRemote: {
          selectTarget(profile: string, workspace: string | null, request: number, panelId?: string): Promise<void>;
        };
      }
    ).__stridetermRemote;

    const selection = bridge.selectTarget("other", "workspace-other", 10, "panel-codex");
    await firstAttempt;
    const updated = vi.fn();
    transport.onStateUpdated(updated);
    window.addEventListener(
      "strideterm:remote-select-panel",
      ((event: CustomEvent<{ panelId: string; handled: boolean; resolve: () => void }>) => {
        event.detail.handled = true;
        selectPanel(event.detail.panelId);
        event.detail.resolve();
      }) as EventListener,
      { once: true },
    );
    window.dispatchEvent(new Event("strideterm:remote-panel-selection-ready"));
    await selection;

    expect(updated).toHaveBeenCalledWith(payload);
    expect(selectPanel).toHaveBeenCalledWith("panel-codex");
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      type: "selection-result",
      requestId: 10,
      ok: true,
      profileId: "other",
      workspaceId: "workspace-other",
      panelId: "panel-codex",
    });
  });

  it("exposes the mobile host directory picker and validates the result identity", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const payload = { remoteClient: { profileId: "profile-1", activeWorkspaceId: "workspace-1" } };
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => payload }) as Response);
    const transport = makeRemoteTransport();
    await transport.getState();

    const pending = transport.browseDirectory!("C:/start");
    const request = JSON.parse(postMessage.mock.calls.at(-1)?.[0] as string);
    expect(request).toMatchObject({
      type: "workspace-browse",
      profileId: "profile-1",
      workspaceId: "workspace-1",
      initialPath: "C:/start",
    });
    expect(request.requestId).toEqual(expect.any(String));

    window.dispatchEvent(
      new CustomEvent("strideterm:workspace-browse-result", {
        detail: { requestId: "stale", profileId: "profile-1", workspaceId: "workspace-1", path: "C:/stale" },
      }),
    );
    window.dispatchEvent(
      new CustomEvent("strideterm:workspace-browse-result", {
        detail: {
          requestId: request.requestId,
          profileId: "wrong-profile",
          workspaceId: "workspace-1",
          path: "C:/wrong",
        },
      }),
    );
    window.dispatchEvent(
      new CustomEvent("strideterm:workspace-browse-result", {
        detail: {
          requestId: request.requestId,
          profileId: "profile-1",
          workspaceId: "workspace-1",
          path: `C:${"/".repeat(4097)}`,
        },
      }),
    );
    window.dispatchEvent(
      new CustomEvent("strideterm:workspace-browse-result", {
        detail: { requestId: request.requestId, profileId: "profile-1", workspaceId: "workspace-1", path: "C:/picked" },
      }),
    );

    await expect(pending).resolves.toBe("C:/picked");
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      type: "workspace-browse-ack",
      requestId: request.requestId,
      ok: true,
    });
  });

  it("uses the mobile host picker before the profile has a workspace", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const payload = { remoteClient: { profileId: "empty-profile", activeWorkspaceId: "" } };
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => payload }) as Response);
    const transport = makeRemoteTransport();
    await transport.getState();

    const pending = transport.browseDirectory!();
    const request = JSON.parse(postMessage.mock.calls.at(-1)?.[0] as string);
    expect(request).toMatchObject({
      type: "workspace-browse",
      profileId: "empty-profile",
      workspaceId: null,
      initialPath: "",
    });
    window.dispatchEvent(
      new CustomEvent("strideterm:workspace-browse-result", {
        detail: {
          requestId: request.requestId,
          profileId: "empty-profile",
          workspaceId: null,
          path: "C:/Projects/First",
        },
      }),
    );
    await expect(pending).resolves.toBe("C:/Projects/First");
  });

  it("resolves mobile browsing cancellation and leaves ordinary browser transport without a picker", async () => {
    const plain = makeRemoteTransport();
    expect(plain.browseDirectory).toBeUndefined();

    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const payload = { remoteClient: { profileId: "profile-1", activeWorkspaceId: null } };
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => payload }) as Response);
    const transport = makeRemoteTransport();
    await transport.getState();
    const pending = transport.browseDirectory!("C:/start");
    const request = JSON.parse(postMessage.mock.calls.at(-1)?.[0] as string);
    window.dispatchEvent(
      new CustomEvent("strideterm:workspace-browse-cancel", { detail: { requestId: request.requestId } }),
    );

    await expect(pending).resolves.toBeNull();
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      type: "workspace-browse-ack",
      requestId: request.requestId,
      ok: false,
    });
  });

  it("cancels a pending browse when the selected profile changes", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    let payload: unknown = { remoteClient: { profileId: "profile-1", activeWorkspaceId: "workspace-1" } };
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => payload }) as Response);
    const transport = makeRemoteTransport();
    await transport.getState();
    const pending = transport.browseDirectory!("C:/start");
    const request = JSON.parse(postMessage.mock.calls.at(-1)?.[0] as string);

    payload = { remoteClient: { profileId: "profile-2", activeWorkspaceId: "workspace-2" } };
    await transport.getState();

    await expect(pending).resolves.toBeNull();
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      type: "workspace-browse-ack",
      requestId: request.requestId,
      ok: false,
    });
  });

  it("cancels a pending browse when the remote session is lost", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const payload = { remoteClient: { profileId: "profile-1", activeWorkspaceId: "workspace-1" } };
    let requestCount = 0;
    globalThis.fetch = vi.fn(async () => {
      requestCount += 1;
      return requestCount === 1
        ? ({ ok: true, json: async () => payload } as Response)
        : ({ ok: false, status: 401, text: async () => "Unauthorized" } as Response);
    });
    const transport = makeRemoteTransport();
    await transport.getState();
    const pending = transport.browseDirectory!("C:/start");
    const request = JSON.parse(postMessage.mock.calls.at(-1)?.[0] as string);

    await transport.activateWorkspace("workspace-1").catch(() => {});

    await expect(pending).resolves.toBeNull();
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      type: "workspace-browse-ack",
      requestId: request.requestId,
      ok: false,
    });
  });

  it("activateWorkspace calls /api/remote-client/workspace/activate with workspaceId", async () => {
    const transport = makeRemoteTransport();
    await transport.activateWorkspace!("ws1").catch(() => {});
    expect(capturedUrls.some((u) => u.includes("/api/remote-client/workspace/activate"))).toBe(true);
    expect(capturedBodies.some((b) => (b as { workspaceId?: string }).workspaceId === "ws1")).toBe(true);
  });

  it("lists and deletes workspace attachments through dedicated routes", async () => {
    const record = {
      transferId: "transfer-1",
      path: ".strideterm/attachments/transfer-1/file.txt",
      size: 12,
      sha256: "a".repeat(64),
      name: "file.txt",
    };
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ attachments: [record] }) } as Response)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) } as Response);
    const transport = makeRemoteTransport();

    await expect(transport.attachmentList?.({ workspaceId: "ws1" })).resolves.toEqual([record]);
    await expect(
      transport.attachmentDelete?.({ workspaceId: "ws1", transferId: record.transferId, name: record.name }),
    ).resolves.toEqual({ ok: true });
    expect(globalThis.fetch).toHaveBeenNthCalledWith(
      1,
      "/api/attachment/list",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ workspaceId: "ws1" }) }),
    );
    expect(globalThis.fetch).toHaveBeenNthCalledWith(
      2,
      "/api/attachment/delete",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ workspaceId: "ws1", transferId: record.transferId, name: record.name }),
      }),
    );
  });

  it("rejects a malformed attachment list from the remote server", async () => {
    globalThis.fetch = vi.fn(
      async () => ({ ok: true, json: async () => ({ attachments: [{ bad: true }] }) }) as Response,
    );
    const transport = makeRemoteTransport();
    await expect(transport.attachmentList?.({ workspaceId: "ws1" })).rejects.toThrow(
      "Invalid attachment list response",
    );
  });

  it("sshCapabilitiesGet sends Settings → SSH's refresh to /api/ssh/capabilities, and only then", async () => {
    // remote-api-refusals.test.ts holds the real server to forwarding exactly this body.
    const transport = makeRemoteTransport();
    await transport.sshCapabilitiesGet!({ refresh: true });
    await transport.sshCapabilitiesGet!();
    const sent = capturedUrls
      .map((url, index) => ({ url, body: capturedBodies[index] }))
      .filter(({ url }) => url.includes("/api/ssh/capabilities"));
    expect(sent.map(({ body }) => body)).toEqual([{ refresh: true }, {}]);
  });

  it("activateSession calls /api/remote-client/session/activate, derives workspaceId from sessionId", async () => {
    const transport = makeRemoteTransport();
    await transport.activateSession!("ws1:panel1").catch(() => {});
    expect(capturedUrls.some((u) => u.includes("/api/remote-client/session/activate"))).toBe(true);
    const body = capturedBodies.find((b) => (b as { sessionId?: string }).sessionId === "ws1:panel1") as {
      workspaceId?: string;
      sessionId?: string;
    };
    expect(body?.workspaceId).toBe("ws1");
    expect(body?.sessionId).toBe("ws1:panel1");
  });

  it("suspend closes the socket and stops reconnecting; resume brings it back with a bounded catch-up", async () => {
    // Production hardening §5 "Session" 6. A WebView in a backgrounded Android app is not a hidden
    // tab: nothing suspends its JS or its sockets, so a streaming terminal keeps streaming over the
    // relay behind a dark screen. The host — which is the only party that knows the app went to the
    // background and how long ago — closes the transport, and the transport must then STAY closed.
    vi.useFakeTimers();
    const connections: { connected: boolean; reconnecting?: boolean; message?: string }[] = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((payload) => connections.push(payload));

    const first = MockWebSocket.instances[0];
    first.open();
    // A revision, so the resumed socket has something to ask a bounded catch-up for. `coreRevision`
    // is the field the transport records (see `noteCoreRevision`).
    first.message({ type: "state:updated", payload: { coreRevision: 7 } });

    const bridge = (window as unknown as Record<string, { suspend(): void; resume(): void; isSuspended(): boolean }>)
      .__stridetermRemote;
    expect(bridge, "the host bridge must exist on a remote transport").toBeTruthy();
    expect(bridge.isSuspended()).toBe(false);

    bridge.suspend();
    expect(first.readyState).toBe(MockWebSocket.CLOSED);
    expect(bridge.isSuspended()).toBe(true);
    // The UI is told it is paused rather than reconnecting: a spinner that never resolves would be a
    // lie, and "stale terminal shown as live" is what the plan forbids.
    const paused = connections.at(-1)!;
    expect(paused.connected).toBe(false);
    expect(paused.reconnecting).toBe(false);
    expect(paused.message).toMatch(/background/i);

    // And it stays closed: no timer, no probe, no new socket, however long we wait.
    const socketsAfterSuspend = MockWebSocket.instances.length;
    await vi.advanceTimersByTimeAsync(60_000);
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(MockWebSocket.instances.length).toBe(socketsAfterSuspend);

    // Resume opens exactly one socket, and its URL carries the revision — so the server sends one
    // catch-up core rather than the client re-fetching everything over HTTP.
    bridge.resume();
    expect(MockWebSocket.instances.length).toBe(socketsAfterSuspend + 1);
    const resumed = MockWebSocket.instances.at(-1)!;
    expect(resumed.url).toContain("rev=7");
    expect(bridge.isSuspended()).toBe(false);
  });

  it("a resume onto a session that is gone reports it instead of reconnecting forever", async () => {
    // WHY A RESUME CANNOT JUST OPEN A SOCKET. The gap before a resume is arbitrary — a glance at a
    // notification, or a phone in a pocket overnight — so the session it reattaches to may be gone:
    // the desktop's idle deadline, the relay's viewer TTL, a desktop that restarted. A REJECTED
    // UPGRADE tells the page nothing a flaky network would not: a close event, no status, no body. So
    // it answers with a reconnect backoff and retries a session that will never come back, the host
    // is never told, and the phone says "reconnecting" until someone kills the screen. The request
    // the resume also sends is what has a status code.
    vi.useFakeTimers();
    const posted: string[] = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(message),
    };
    const transport = makeRemoteTransport();
    transport.onConnectionState(() => {});
    MockWebSocket.instances[0].open();

    const bridge = (
      window as unknown as Record<
        string,
        { suspend(): void; resume(): void; isSuspended(): boolean; isSessionLost(): boolean }
      >
    ).__stridetermRemote;
    bridge.suspend();

    // Away long enough that the session ended while nothing was watching.
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 401, text: async () => "" }) as Response);
    bridge.resume();
    const socketsAfterResume = MockWebSocket.instances.length;
    await vi.advanceTimersByTimeAsync(0);

    // The verdict is reached from the request, not from the socket — and it is the SAME verdict a
    // live page reaches on its own 401, so the host needs no second path to handle it.
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(bridge.isSessionLost()).toBe(true);
    expect(bridge.isSuspended()).toBe(true);
    expect(posted.map((message) => JSON.parse(message)).filter((message) => message.type === "session-lost")).toEqual([
      { type: "session-lost", reason: "unauthorized" },
    ]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(MockWebSocket.instances.length).toBe(socketsAfterResume);
    delete (window as unknown as Record<string, unknown>).StridetermHost;
  });

  it("a resume that lands on a live session re-syncs the state it missed", async () => {
    // The other half of the same call: the request is not only a liveness check. A page that was away
    // has stale state and a socket catch-up it cannot be sure arrived, so what comes back is handed
    // to the ordinary state listeners.
    vi.useFakeTimers();
    const states: unknown[] = [];
    const transport = makeRemoteTransport();
    transport.onStateUpdated((payload) => states.push(payload));
    MockWebSocket.instances[0].open();

    const bridge = (window as unknown as Record<string, { suspend(): void; resume(): void }>).__stridetermRemote;
    bridge.suspend();
    const before = states.length;
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ coreRevision: 42 }) }) as Response);

    bridge.resume();
    await vi.advanceTimersByTimeAsync(0);

    expect(states.length).toBe(before + 1);
    expect(states.at(-1)).toEqual({ coreRevision: 42 });
    // And the revision it carried is now the one the NEXT socket asks its catch-up from.
    bridge.suspend();
    bridge.resume();
    expect(MockWebSocket.instances.at(-1)!.url).toContain("rev=42");
  });

  it("recovers a resumed session from transient probe failures without showing them", async () => {
    vi.useFakeTimers();
    globalThis.fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("network waking up"))
      .mockResolvedValueOnce({ ok: false, status: 502, text: async () => "" } as Response)
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ coreRevision: 43 }) } as Response);
    const connections: Array<{ connected: boolean; message?: string }> = [];
    const states: unknown[] = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => connections.push(state));
    transport.onStateUpdated((state) => states.push(state));
    MockWebSocket.instances[0].open();
    const bridge = (window as unknown as Record<string, { suspend(): void; resume(): void }>).__stridetermRemote;
    bridge.suspend();
    const connectionCount = connections.length;

    bridge.resume();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    expect(states.at(-1)).toEqual({ coreRevision: 43 });
    expect(connections.slice(connectionCount).filter((state) => !state.connected)).toEqual([]);
  });

  it.each([
    [403, "not approved"],
    [530, "origin has been unregistered from Argo Tunnel"],
    [502, "origin has been unregistered from Argo Tunnel"],
  ])("does not retry terminal wake probe failure %i", async (status, body) => {
    vi.useFakeTimers();
    globalThis.fetch = vi.fn(async () => ({ ok: false, status, text: async () => body }) as unknown as Response);
    const connections: Array<{ connected: boolean; code?: number }> = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => connections.push(state));
    MockWebSocket.instances[0].open();
    const bridge = (window as unknown as Record<string, { suspend(): void; resume(): void }>).__stridetermRemote;
    bridge.suspend();
    const connectionCount = connections.length;

    bridge.resume();
    await vi.advanceTimersByTimeAsync(0);

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(connections.slice(connectionCount).filter((state) => !state.connected)).toEqual([
      expect.objectContaining({ code: status }),
    ]);
  });

  it("shows one failure after bounded wake recovery is exhausted", async () => {
    vi.useFakeTimers();
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 503, text: async () => "" }) as unknown as Response);
    const connections: Array<{ connected: boolean; code?: number }> = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => connections.push(state));
    MockWebSocket.instances[0].open();
    const bridge = (window as unknown as Record<string, { suspend(): void; resume(): void }>).__stridetermRemote;
    bridge.suspend();
    const connectionCount = connections.length;

    bridge.resume();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    expect(connections.slice(connectionCount).filter((state) => !state.connected)).toEqual([
      expect.objectContaining({ code: 503 }),
    ]);
  });

  it.each(["fetch", "body"] as const)(
    "retries a wake timeout during %s and stops after three finite attempts",
    async (phase) => {
      vi.useFakeTimers();
      globalThis.fetch = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal as AbortSignal;
        const aborts = new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
        if (phase === "fetch") return aborts;
        return Promise.resolve({ ok: false, status: 503, text: () => aborts } as unknown as Response);
      });
      const connections: Array<{ connected: boolean; code?: number }> = [];
      const transport = makeRemoteTransport();
      transport.onConnectionState((state) => connections.push(state));
      MockWebSocket.instances[0].open();
      const bridge = (window as unknown as Record<string, { suspend(): void; resume(): void }>).__stridetermRemote;
      bridge.suspend();
      const connectionCount = connections.length;

      bridge.resume();
      await vi.advanceTimersByTimeAsync(2_499);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(connections.slice(connectionCount).filter((state) => !state.connected)).toEqual([]);
      await vi.advanceTimersByTimeAsync(6_000);

      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      expect(connections.slice(connectionCount).filter((state) => !state.connected)).toHaveLength(1);
    },
  );

  it("drops an old wake result after suspend and a newer resume", async () => {
    vi.useFakeTimers();
    let resolveOldJson!: (body: unknown) => void;
    const oldJson = new Promise<unknown>((resolve) => {
      resolveOldJson = resolve;
    });
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => oldJson } as Response)
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ coreRevision: 45 }) } as Response);
    const states: unknown[] = [];
    const transport = makeRemoteTransport();
    transport.onStateUpdated((state) => states.push(state));
    MockWebSocket.instances[0].open();
    const bridge = (window as unknown as Record<string, { suspend(): void; resume(): void }>).__stridetermRemote;

    bridge.suspend();
    bridge.resume();
    await vi.advanceTimersByTimeAsync(0);
    bridge.suspend();
    bridge.resume();
    await vi.advanceTimersByTimeAsync(0);
    resolveOldJson({ coreRevision: 44 });
    await vi.runAllTimersAsync();

    expect(states).toEqual([{ coreRevision: 45 }]);
  });

  it("ignores a stale 401 whose body completes after a newer resume", async () => {
    vi.useFakeTimers();
    let resolveOldBody!: (body: string) => void;
    const oldBody = new Promise<string>((resolve) => {
      resolveOldBody = resolve;
    });
    const posted: string[] = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(message),
    };
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 401, text: () => oldBody } as Response)
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ coreRevision: 46 }) } as Response);
    const states: unknown[] = [];
    const transport = makeRemoteTransport();
    transport.onStateUpdated((state) => states.push(state));
    MockWebSocket.instances[0].open();
    const bridge = (
      window as unknown as Record<
        string,
        { suspend(): void; resume(): void; isSessionLost(): boolean; isSuspended(): boolean }
      >
    ).__stridetermRemote;

    bridge.suspend();
    bridge.resume();
    await vi.advanceTimersByTimeAsync(0);
    bridge.suspend();
    bridge.resume();
    await vi.advanceTimersByTimeAsync(0);
    resolveOldBody("no session");
    await vi.advanceTimersByTimeAsync(30_000);

    expect(states).toEqual([{ coreRevision: 46 }]);
    expect(bridge.isSessionLost()).toBe(false);
    expect(bridge.isSuspended()).toBe(false);
    expect(posted.map((message) => JSON.parse(message)).filter((message) => message.type === "session-lost")).toEqual(
      [],
    );
  });

  it("accepts a live resumed socket as recovery and cancels probe retries", async () => {
    vi.useFakeTimers();
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 503, text: async () => "" }) as unknown as Response);
    const connections: Array<{ connected: boolean; message?: string }> = [];
    const states: unknown[] = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => connections.push(state));
    transport.onStateUpdated((state) => states.push(state));
    const first = MockWebSocket.instances[0];
    first.open();
    first.message({ type: "state:updated", payload: { coreRevision: 46 } });
    transport.subscribeTerminals(["ws1:a"]);
    const bridge = (window as unknown as Record<string, { suspend(): void; resume(): void }>).__stridetermRemote;
    bridge.suspend();
    const connectionCount = connections.length;

    bridge.resume();
    await vi.advanceTimersByTimeAsync(0);
    const resumed = MockWebSocket.instances.at(-1)!;
    expect(resumed.url).toContain("rev=46");
    transport.writeTerminal("ws1:a", "draft");
    transport.submitTerminal("ws1:a", "draft", "ws1");
    resumed.open();
    resumed.message({ type: "state:updated", payload: { coreRevision: 47 } });
    await vi.runAllTimersAsync();

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(connections.slice(connectionCount).filter((state) => !state.connected)).toEqual([]);
    expect(states.at(-1)).toEqual({ coreRevision: 47 });
    expect(resumed.sent.map((message) => JSON.parse(message))).toEqual(
      expect.arrayContaining([
        { type: "terminal:subscribe", sessionIds: ["ws1:a"] },
        { type: "terminal:input", sessionId: "ws1:a", data: "draft" },
        { type: "terminal:submit", sessionId: "ws1:a", text: "draft", originWorkspaceId: "ws1" },
      ]),
    );
  });

  it("a resume asks for the state once, not once per foreground event", async () => {
    // A foreground fires visibilitychange, pageshow and focus within milliseconds of the host's
    // resume(), and `probeAfterResume` answers each of them with the same /api/state the resume
    // itself sends. The 2s throttle is what collapses those into one — and a resume has to claim
    // that window, or every return from the background costs two identical requests on a phone's
    // mobile data.
    vi.useFakeTimers();
    const transport = makeRemoteTransport();
    transport.onStateUpdated(() => {});
    MockWebSocket.instances[0].open();

    const bridge = (window as unknown as Record<string, { suspend(): void; resume(): void }>).__stridetermRemote;
    bridge.suspend();
    const before = capturedUrls.filter((u) => u.includes("/api/state")).length;

    bridge.resume();
    // The resumed socket reaches OPEN, which is what makes the probe take its fetch path rather than
    // its reconnect path — the ordering a real foreground produces.
    MockWebSocket.instances.at(-1)!.open();
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(100);

    expect(capturedUrls.filter((u) => u.includes("/api/state")).length).toBe(before + 1);
  });

  it("a 401 ends the session once: the transport goes quiet and the native host is told", async () => {
    // THE BUG THIS CLOSES. A phone returning from the background re-bootstraps, which takes a
    // control-plane round trip or two. Meanwhile the OLD page still had a cookie the host had just
    // cleared, and it kept polling: /api/state, /api/attention/sync, a reconnecting socket. Every one
    // came back 401, every 401 reached the host as an HTTP error, and the host tore down the
    // re-bootstrap that was in flight. Six tickets were minted for one open; one was ever redeemed.
    vi.useFakeTimers();
    const posted: string[] = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(message),
    };
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 401, text: async () => "" }) as Response);

    const connections: { connected: boolean; reconnecting?: boolean; message?: string }[] = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((payload) => connections.push(payload));
    MockWebSocket.instances[0].open();

    await expect(transport.getState()).rejects.toThrow();

    const bridge = (
      window as unknown as Record<string, { resume(): void; isSuspended(): boolean; isSessionLost(): boolean }>
    ).__stridetermRemote;
    expect(bridge.isSessionLost()).toBe(true);
    // Quiet: socket closed, and no reconnect however long we wait or however many resume probes fire.
    expect(bridge.isSuspended()).toBe(true);
    const socketsAfter401 = MockWebSocket.instances.length;
    await vi.advanceTimersByTimeAsync(60_000);
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(MockWebSocket.instances.length).toBe(socketsAfter401);

    // Nor does pull-to-refresh punch through. That gesture is what a person does at a screen that
    // has gone quiet, and after a 401 that is every screen — so it is the one path most likely to
    // reopen the storm by hand.
    await transport.refresh!();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(MockWebSocket.instances.length).toBe(socketsAfter401);

    // The host hears it exactly once, however many requests were already in flight.
    await expect(transport.getState()).rejects.toThrow();
    expect(posted.map((message) => JSON.parse(message)).filter((message) => message.type === "session-lost")).toEqual([
      { type: "session-lost", reason: "unauthorized" },
    ]);

    // And the banner says the session ended rather than "reconnecting" — the page is not coming back
    // on its own, the host is what brings it back, and with a host listening the banner may say so.
    const ended = connections.at(-1)!;
    expect(ended.connected).toBe(false);
    expect(ended.reconnecting).toBe(false);
    expect(ended.message).toMatch(/session ended/i);
    expect(ended.message).toMatch(/from the app/i);

    // A host that re-bootstraps onto this same document resumes it, and that un-latches the verdict.
    bridge.resume();
    expect(bridge.isSessionLost()).toBe(false);
    expect(MockWebSocket.instances.length).toBe(socketsAfter401 + 1);
    delete (window as unknown as Record<string, unknown>).StridetermHost;
  });

  it("a wake probe redirected to the same-origin relay bootstrap reports the session lost", async () => {
    vi.useFakeTimers();
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    globalThis.fetch = vi.fn(async () =>
      redirectedResponse(
        "<!doctype html><title>Relay bootstrap</title>",
        `${window.location.origin}/__relay/bootstrap`,
        {
          status: 200,
          headers: { "Content-Type": "text/html" },
        },
      ),
    );
    const transport = makeRemoteTransport();
    transport.onConnectionState(() => {});
    MockWebSocket.instances[0].open();
    const bridge = (
      window as unknown as Record<
        string,
        { suspend(): void; resume(): void; isSessionLost(): boolean; isSuspended(): boolean }
      >
    ).__stridetermRemote;

    bridge.suspend();
    bridge.resume();
    await vi.advanceTimersByTimeAsync(0);

    expect(bridge.isSessionLost()).toBe(true);
    expect(bridge.isSuspended()).toBe(true);
    expect(
      postMessage.mock.calls
        .map(([message]) => JSON.parse(message as string))
        .filter(({ type }) => type === "session-lost"),
    ).toEqual([{ type: "session-lost", reason: "unauthorized" }]);
  });

  it("a Jira failure on any route throws the typed jiraError and never reports the session lost", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    const body = JSON.stringify({
      error: "Jira rejected this connection. Sign in again.",
      jiraError: { code: "auth-expired", retryAfterMs: 1500 },
    });
    // 424 is what the server answers; a 401 carrying the same body must not end the session either.
    for (const status of [424, 401]) {
      globalThis.fetch = vi.fn(async () => ({ ok: false, status, text: async () => body }) as Response);
      const transport = makeRemoteTransport();
      const error = await transport.startTask!({ workspaceId: "ws-1" }).then(
        () => undefined,
        (cause: unknown) => cause as Error & { jiraError?: { code: string; retryAfterMs?: number } },
      );
      expect(error?.message).toBe("Jira rejected this connection. Sign in again.");
      expect(error?.jiraError).toEqual({ code: "auth-expired", retryAfterMs: 1500 });
    }
    expect(
      postMessage.mock.calls
        .map(([message]) => JSON.parse(message as string))
        .filter(({ type }) => type === "session-lost"),
    ).toEqual([]);
  });

  it("a burst of relay bootstrap redirects reports the session lost exactly once", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    globalThis.fetch = vi.fn(async () =>
      redirectedResponse("<html>expired</html>", `${window.location.origin}/__relay/bootstrap?return=%2Fapi%2Fstate`, {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );
    const transport = makeRemoteTransport();

    await Promise.allSettled([transport.getState(), transport.getState(), transport.getState()]);

    expect(
      postMessage.mock.calls
        .map(([message]) => JSON.parse(message as string))
        .filter(({ type }) => type === "session-lost"),
    ).toEqual([{ type: "session-lost", reason: "unauthorized" }]);
  });

  it("does not report an unrelated redirected HTML response as connected or session loss", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage };
    globalThis.fetch = vi.fn(async () =>
      redirectedResponse("<!doctype html><title>Proxy page</title>", "https://login.example.test/sign-in", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );
    const connections: Array<{ connected: boolean }> = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => connections.push(state));
    const before = connections.length;

    await expect(transport.getState()).rejects.toThrow(/invalid JSON response/i);

    expect(connections.slice(before)).toEqual([expect.objectContaining({ connected: false })]);
    expect(
      postMessage.mock.calls
        .map(([message]) => JSON.parse(message as string))
        .filter(({ type }) => type === "session-lost"),
    ).toEqual([]);
  });

  it("with no native host the banner asks the person to reload, and promises no app", async () => {
    // The same 401, in a browser tab opened from a share URL. Nothing is going to re-bootstrap this
    // page: the reader IS the recovery mechanism, so a banner saying the app is reopening it would be
    // a promise with nobody behind it.
    expect((window as unknown as Record<string, unknown>).StridetermHost).toBeUndefined();
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 401, text: async () => "" }) as Response);

    const connections: { connected: boolean; message?: string }[] = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((payload) => connections.push(payload));
    MockWebSocket.instances[0].open();

    await expect(transport.getState()).rejects.toThrow();

    // Quiet all the same — the protection of the desktop does not depend on anyone listening.
    const bridge = (window as unknown as Record<string, { isSessionLost(): boolean; isSuspended(): boolean }>)
      .__stridetermRemote;
    expect(bridge.isSessionLost()).toBe(true);
    expect(bridge.isSuspended()).toBe(true);

    const ended = connections.at(-1)!;
    expect(ended.message).toMatch(/session ended/i);
    expect(ended.message).toMatch(/reload/i);
    expect(ended.message).not.toMatch(/from the app/i);
  });

  it("a close that arrives while suspended does not start a reconnect loop", async () => {
    // The ordering that actually happens on a phone: the socket is closing when the host suspends,
    // and the close event lands afterwards. Before the suspend flag existed, that close scheduled a
    // reconnect and the transport came back up behind a screen nobody was looking at.
    vi.useFakeTimers();
    const transport = makeRemoteTransport();
    transport.onConnectionState(() => undefined);
    const first = MockWebSocket.instances[0];
    first.open();

    const bridge = (window as unknown as Record<string, { suspend(): void; isSuspended(): boolean }>)
      .__stridetermRemote;
    bridge.suspend();
    const socketsAfterSuspend = MockWebSocket.instances.length;
    // The late close, delivered on the socket the suspend already abandoned.
    first.close(1006, "network went away");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(MockWebSocket.instances.length).toBe(socketsAfterSuspend);
  });

  it("reconnect resync is single-path: WS ?rev= catch-up, never a duplicate /api/state fetch", async () => {
    vi.useFakeTimers();
    const states: unknown[] = [];
    const connections: unknown[] = [];
    const transport = makeRemoteTransport();
    transport.onStateUpdated((payload) => states.push(payload));
    transport.onConnectionState((payload) => connections.push(payload));

    // First connect + a bootstrap revision handed over the WS (records rev=5).
    const first = MockWebSocket.instances[0];
    first.open();
    first.message({ type: "state:updated", payload: { coreRevision: 5 } });
    expect(states).toHaveLength(1);

    // Drop the socket → schedule a reconnect.
    first.close(1006);
    expect(connections).toContainEqual(expect.objectContaining({ connected: false, reconnecting: true, attempt: 1 }));

    vi.advanceTimersByTime(500);
    const second = MockWebSocket.instances[1];
    // The reconnect URL carries our last known revision — this is the ONE channel
    // the server uses to decide whether we still need a catch-up core.
    expect(second.url).toContain("rev=5");
    second.open();
    // Let any (unwanted) async HTTP settle.
    for (let i = 0; i < 5; i += 1) {
      await Promise.resolve();
    }

    expect(connections).toContainEqual(expect.objectContaining({ connected: true, reconnected: true }));
    // Single-path: the reconnect must NOT ALSO fetch state over HTTP. The old
    // behaviour issued GET /api/state on every reconnect, so a stale reconnect
    // transferred the core twice (WS catch-up + HTTP). That path is gone.
    expect(capturedUrls).not.toContain("/api/state");
    // The server pushes exactly one catch-up core over the WS — that single body
    // is the only state transfer on resync.
    second.message({ type: "state:updated", payload: { coreRevision: 6 } });
    expect(states).toHaveLength(2);
  });

  it.each([
    ["fetch", "/api/git/fetch", "gitFetch", "git.fetch"],
    ["pull", "/api/git/pull", "gitPull", "git.pull"],
    ["push", "/api/git/push", "gitPush", "git.push"],
  ] as const)(
    "resolves a pending Git %s from its scoped result after reconnect and profile switching",
    async (action, endpoint, storeMethod, operationKind) => {
      vi.useFakeTimers();
      setActivePinia(createPinia());
      const workspace = (id: string, profileId: string) => ({
        id,
        name: id,
        profileId,
        kind: "terminal",
        cwd: "/repo",
        gitRoots: ["/repo"],
        activePanelId: `${id}:panel`,
        panels: [{ id: `${id}:panel`, title: "Terminal", command: "" }],
      });
      const payload = (profileId: string, workspaceId: string, coreRevision: number, lastResults: unknown[] = []) => {
        const activeWorkspace = workspace(workspaceId, profileId);
        return {
          coreRevision,
          meta: { appVersion: "test", platform: "test", repositoryUrl: "", versionCheck: {}, recoveryCandidates: [] },
          appState: {
            activeWorkspaceId: workspaceId,
            profiles: [
              { id: "p1", name: "Profile 1", color: "#fff", workspaceIds: ["ws1"] },
              { id: "p2", name: "Profile 2", color: "#fff", workspaceIds: ["ws2"] },
            ],
            workspaces: [workspace("ws1", "p1"), workspace("ws2", "p2")],
            windowSlots: [],
            settings: {},
            tabTemplates: [],
            ssh: { hosts: [], keys: [], certificates: [], knownHosts: {}, settings: {} },
          },
          remoteClient: { id: "remote-test", profileId, activeWorkspaceId: workspaceId, activeSessionId: "" },
          workspace: { workspace: activeWorkspace, project: activeWorkspace, sessions: [] },
          git: { workspaces: {}, activeWorkspace: null, connections: [] },
          attention: { sessions: {}, alerts: [] },
          operations: { running: [], lastResults },
        };
      };
      const initial = payload("p1", "ws1", 9);
      const outcome = {
        operationId: `op-${action}-profile-switch`,
        kind: operationKind,
        profileId: "p1",
        workspaceId: "ws1",
        rootPath: "/repo",
        finishedAt: new Date().toISOString(),
        error: { code: "git_operation_failed", message: `${action} failed while disconnected.` },
      };
      const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
      globalThis.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const pathname = String(url);
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        requests.push({ url: pathname, body });
        const responseBody =
          pathname === endpoint
            ? { started: true, operationId: `op-${action}-profile-switch` }
            : pathname === "/api/remote-client/profile/activate" && body.profileId === "p2"
              ? payload("p2", "ws2", 10)
              : pathname === "/api/remote-client/profile/activate"
                ? payload("p1", "ws1", 11, [outcome])
                : pathname === "/api/state"
                  ? initial
                  : {};
        return { ok: true, json: async () => responseBody } as Response;
      });

      const transport = makeRemoteTransport();
      const appStore = useAppStore();
      const gitUi = useGitUiStore();
      appStore.init(transport);
      gitUi.init(transport);
      const first = MockWebSocket.instances[0];
      first.open();
      first.message({ type: "state:updated", payload: initial });
      await vi.waitFor(() => expect(appStore.myActiveProfileId).toBe("p1"));
      gitUi.setActiveRoot("ws1", "/repo");
      gitUi.setStagedCommitMessage("ws1", "/repo", "Keep the staged commit draft after reconnect.");

      let settled = false;
      const pending = gitUi[storeMethod]("ws1").finally(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(requests.map((request) => request.url)).toContain(endpoint));
      await vi.waitFor(() => expect(gitUi.get("ws1").busyAction).toBe(action));

      first.close(1006);
      await vi.advanceTimersByTimeAsync(500);
      const second = MockWebSocket.instances[1];
      second.open();
      await appStore.activateProfile("p2");
      await nextTick();

      expect(appStore.myActiveProfileId).toBe("p2");
      expect(settled).toBe(false);
      expect(gitUi.get("ws1").busyAction).toBe(action);

      await appStore.activateProfile("p1");
      await pending;
      expect(appStore.myActiveProfileId).toBe("p1");
      expect(gitUi.get("ws1").busyAction).toBe("");
      expect(gitUi.get("ws1").lastResult).toMatchObject({
        ok: false,
        summary: `${action} failed while disconnected.`,
      });
      expect(gitUi.getStagedCommitMessage("ws1", "/repo")).toBe("Keep the staged commit draft after reconnect.");
      expect(requests.filter((request) => request.url === endpoint)).toHaveLength(1);
      expect(requests.find((request) => request.url === endpoint)?.body).toEqual(
        expect.objectContaining({ workspaceId: "ws1", rootPath: "/repo", idempotencyKey: expect.any(String) }),
      );
    },
  );

  it("stops a WebSocket handshake that stays CONNECTING instead of leaving the reconnect banner forever", async () => {
    vi.useFakeTimers();
    const connections: Array<{ connected: boolean; reconnecting?: boolean; attempt?: number }> = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => connections.push(state));
    const first = MockWebSocket.instances[0];
    first.open();

    first.close(1006);
    await vi.advanceTimersByTimeAsync(500);
    expect(MockWebSocket.instances.at(-1)!.readyState).toBe(MockWebSocket.CONNECTING);

    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(MockWebSocket.instances.at(-1)!.readyState).toBe(MockWebSocket.CONNECTING);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(MockWebSocket.instances.at(-1)!.readyState).toBe(MockWebSocket.CONNECTING);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(connections.at(-1)).toEqual(expect.objectContaining({ connected: false, reconnecting: false, attempt: 3 }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("puts a deadline on the initial WebSocket handshake too", async () => {
    vi.useFakeTimers();
    const connections: Array<{ connected: boolean; reconnecting?: boolean; attempt?: number }> = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => connections.push(state));

    await vi.advanceTimersByTimeAsync(10_000);

    expect(MockWebSocket.instances[0].readyState).toBe(MockWebSocket.CLOSED);
    expect(connections.at(-1)).toEqual(expect.objectContaining({ connected: false, reconnecting: true, attempt: 1 }));
  });

  it("counts handshake timeouts separately from ordinary close retries", async () => {
    vi.useFakeTimers();
    const connections: Array<{ connected: boolean; reconnecting?: boolean; attempt?: number }> = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => connections.push(state));
    MockWebSocket.instances[0].open();

    MockWebSocket.instances[0].close(1006);
    await vi.advanceTimersByTimeAsync(500);
    MockWebSocket.instances.at(-1)!.close(1006);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(connections.at(-1)).toEqual(expect.objectContaining({ connected: false, reconnecting: true }));
    expect(MockWebSocket.instances.at(-1)!.readyState).toBe(MockWebSocket.CLOSED);
  });

  describe("a WebSocket the server keeps refusing", () => {
    function startTransport() {
      vi.useFakeTimers();
      const posted: string[] = [];
      (window as unknown as Record<string, unknown>).StridetermHost = {
        postMessage: (message: string) => posted.push(message),
      };
      const connections: Array<{ connected: boolean; reconnecting?: boolean; attempt?: number; message?: string }> = [];
      const transport = makeRemoteTransport();
      transport.onConnectionState((state) => connections.push(state));
      const sessionLost = () =>
        posted.map((message) => JSON.parse(message)).filter((message) => message.type === "session-lost");
      return { connections, sessionLost };
    }

    it("stops after three open-then-close('unauthorized') cycles and reports the session as lost", async () => {
      // Behind the phone's e2e proxy every upgrade is accepted locally and closed afterwards, so the
      // page sees OPEN then CLOSE(1011, "unauthorized") forever.
      const { connections, sessionLost } = startTransport();
      const bridge = (window as unknown as Record<string, { isSessionLost(): boolean }>).__stridetermRemote;

      for (let i = 0; i < 3; i += 1) {
        const socket = MockWebSocket.instances.at(-1)!;
        socket.open();
        socket.close(1011, "unauthorized");
        if (i < 2) {
          expect(bridge.isSessionLost()).toBe(false);
          await vi.advanceTimersByTimeAsync(10_000);
        }
      }

      expect(bridge.isSessionLost()).toBe(true);
      expect(sessionLost()).toEqual([{ type: "session-lost", reason: "unauthorized" }]);
      expect(connections.at(-1)).toEqual(expect.objectContaining({ connected: false, reconnecting: false }));
      const sockets = MockWebSocket.instances.length;
      expect(sockets).toBe(3);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(MockWebSocket.instances.length).toBe(sockets);
    });

    it("treats a server-initiated 1008 close as the session ending, immediately", async () => {
      const { sessionLost } = startTransport();
      const socket = MockWebSocket.instances[0];
      socket.open();
      socket.close(1008, "session expired");

      expect(sessionLost()).toEqual([{ type: "session-lost", reason: "expired" }]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(MockWebSocket.instances.length).toBe(1);
    });

    it("does not count unauthorized closes that were separated by a healthy connection", async () => {
      const { sessionLost } = startTransport();
      for (let i = 0; i < 2; i += 1) {
        const socket = MockWebSocket.instances.at(-1)!;
        socket.open();
        socket.close(1011, "unauthorized");
        await vi.advanceTimersByTimeAsync(10_000);
      }
      const healthy = MockWebSocket.instances.at(-1)!;
      healthy.open();
      healthy.message({ type: "state:updated", payload: { coreRevision: 1 } });
      healthy.close(1006);
      await vi.advanceTimersByTimeAsync(10_000);
      const next = MockWebSocket.instances.at(-1)!;
      next.open();
      next.close(1011, "unauthorized");

      expect(sessionLost()).toEqual([]);
    });

    it("grows the backoff across open-then-immediate-close cycles instead of resetting it on every open", async () => {
      const { connections } = startTransport();
      const delays: number[] = [];
      for (let i = 0; i < 4; i += 1) {
        const socket = MockWebSocket.instances.at(-1)!;
        socket.open();
        socket.close(1006);
        const state = connections.at(-1)! as { reconnectAt?: number; attempt?: number };
        expect(state.attempt).toBe(i + 1);
        delays.push(Number(state.reconnectAt) - Date.now());
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(delays).toEqual([500, 1_000, 2_000, 4_000]);
    });

    it("resets the backoff once the connection proved healthy", async () => {
      const { connections } = startTransport();
      for (let i = 0; i < 2; i += 1) {
        const socket = MockWebSocket.instances.at(-1)!;
        socket.open();
        socket.close(1006);
        await vi.advanceTimersByTimeAsync(10_000);
      }
      // Stays up past the stability window with no message at all.
      const stable = MockWebSocket.instances.at(-1)!;
      stable.open();
      await vi.advanceTimersByTimeAsync(5_000);
      stable.close(1006);
      expect(connections.at(-1)).toEqual(expect.objectContaining({ reconnecting: true, attempt: 1 }));
    });

    it("still reconnects after an ordinary 1006 drop, however many times", async () => {
      const { connections, sessionLost } = startTransport();
      for (let i = 0; i < 6; i += 1) {
        const socket = MockWebSocket.instances.at(-1)!;
        socket.open();
        socket.close(1006);
        expect(connections.at(-1)).toEqual(expect.objectContaining({ connected: false, reconnecting: true }));
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(MockWebSocket.instances.length).toBe(7);
      expect(sessionLost()).toEqual([]);
    });
  });

  it("reports deduplicated redacted connection-state diagnostics to the native host", () => {
    const posted: string[] = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(message),
    };
    makeRemoteTransport();
    const socket = MockWebSocket.instances[0];

    socket.open();
    socket.open();
    socket.close(1006, "secret reason must not cross the host boundary");

    expect(posted.map((message) => JSON.parse(message))).toEqual([
      { type: "bridge-ready", terminalReadyProtocol: 1 },
      { type: "connection-state", connected: true, reconnecting: false, connectionGeneration: 1 },
      {
        type: "connection-state",
        connected: false,
        reconnecting: true,
        connectionGeneration: 1,
        attempt: 1,
        code: 1006,
      },
    ]);
  });

  it("increments connectionGeneration on every reconnect socket attempt", async () => {
    vi.useFakeTimers();
    const posted: Array<Record<string, unknown>> = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(JSON.parse(message)),
    };
    makeRemoteTransport();
    MockWebSocket.instances[0].open();
    MockWebSocket.instances[0].close(1006);
    await vi.advanceTimersByTimeAsync(500);
    expect(MockWebSocket.instances).toHaveLength(2);
    MockWebSocket.instances[1].open();
    const generations = posted
      .filter((message) => message.type === "connection-state" && message.connected === true)
      .map((message) => message.connectionGeneration);
    expect(generations).toEqual([1, 2]);
  });

  it("retries terminal readiness until the renderer listener is ready, then validates the target", async () => {
    vi.useFakeTimers();
    const posted: Array<Record<string, unknown>> = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(JSON.parse(message)),
    };
    makeRemoteTransport();
    const socket = MockWebSocket.instances[0];
    socket.open();
    socket.message({
      type: "state:updated",
      payload: {
        remoteClient: {
          id: "client-1",
          profileId: "p1",
          activeWorkspaceId: "ws1",
          activeSessionId: "ws1:panel1",
          workspaceGrid: null,
        },
        appState: { workspaces: [{ id: "ws1", panels: [{ id: "panel1" }] }] },
      },
    });
    const request = (window as unknown as { __stridetermRemote: { requestTerminalReady(value: unknown): void } })
      .__stridetermRemote.requestTerminalReady;
    let dispatched = false;
    const readyRequestListener = vi.fn();
    const onReadyRequest = (event: Event) => {
      const detail = (event as CustomEvent<{ respond: (ready: boolean, kind: string) => void }>).detail;
      dispatched = true;
      readyRequestListener();
      detail.respond(true, "terminal");
    };
    request({
      requestId: 11,
      documentEpoch: 3,
      openAttempt: 2,
      target: { profileId: "p1", workspaceId: "ws1", panelId: "panel1" },
      connectionGeneration: 1,
    });
    expect(dispatched).toBe(false);
    expect(posted.some((message) => message.type === "terminal-ready")).toBe(false);
    window.addEventListener("strideterm:remote-terminal-ready-request", onReadyRequest, { once: true });
    await vi.advanceTimersByTimeAsync(300);
    expect(dispatched).toBe(true);
    expect(readyRequestListener).toHaveBeenCalledTimes(1);
    expect(posted.at(-1)).toEqual({
      type: "terminal-ready",
      requestId: 11,
      documentEpoch: 3,
      openAttempt: 2,
      target: { profileId: "p1", workspaceId: "ws1", panelId: "panel1" },
      connectionGeneration: 1,
      ready: true,
      viewKind: "terminal",
    });
    request({
      requestId: 12,
      documentEpoch: 3,
      openAttempt: 2,
      target: { profileId: "other", workspaceId: "ws1", panelId: "panel1" },
      connectionGeneration: 1,
    });
    expect(posted.at(-1)).toMatchObject({ type: "terminal-ready", requestId: 12, ready: false });
  });

  it("reports a bounded terminal readiness timeout once with safe metadata", async () => {
    vi.useFakeTimers();
    const posted: Array<Record<string, unknown>> = [];
    const logRenderer = vi.fn();
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(JSON.parse(message)),
    };
    (window as unknown as Record<string, unknown>).strideterm = { logRenderer };
    makeRemoteTransport();
    const socket = MockWebSocket.instances[0];
    socket.open();
    socket.message({
      type: "state:updated",
      payload: {
        remoteClient: {
          id: "client-1",
          profileId: "p1",
          activeWorkspaceId: "ws1",
          activeSessionId: "ws1:panel1",
          workspaceGrid: null,
        },
        appState: { workspaces: [{ id: "ws1", panels: [{ id: "panel1" }] }] },
      },
    });
    const request = (window as unknown as { __stridetermRemote: { requestTerminalReady(value: unknown): void } })
      .__stridetermRemote.requestTerminalReady;
    request({
      requestId: 21,
      documentEpoch: 3,
      openAttempt: 2,
      target: { profileId: "p1", workspaceId: "ws1", panelId: "panel1" },
      connectionGeneration: 1,
    });

    await vi.advanceTimersByTimeAsync(25_000);

    expect(posted.filter((message) => message.type === "terminal-ready" && message.requestId === 21)).toEqual([
      expect.objectContaining({ ready: false, viewKind: "empty-state", reason: "timeout" }),
    ]);
    expect(logRenderer).toHaveBeenCalledTimes(1);
    expect(logRenderer).toHaveBeenCalledWith("warn", "remote terminal readiness timed out", {
      requestId: 21,
      connectionGeneration: 1,
      attempts: 83,
      reason: "timeout",
    });
  });

  it.each(["target-change", "disconnect"] as const)("invalidates pending readiness on %s", (invalidation) => {
    vi.useFakeTimers();
    const posted: Array<Record<string, unknown>> = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(JSON.parse(message)),
    };
    makeRemoteTransport();
    const socket = MockWebSocket.instances[0];
    socket.open();
    socket.message({
      type: "state:updated",
      payload: {
        remoteClient: {
          id: "client-1",
          profileId: "p1",
          activeWorkspaceId: "ws1",
          activeSessionId: "ws1:panel1",
          workspaceGrid: null,
        },
        appState: { workspaces: [{ id: "ws1", panels: [{ id: "panel1" }] }] },
      },
    });
    const request = (window as unknown as { __stridetermRemote: { requestTerminalReady(value: unknown): void } })
      .__stridetermRemote.requestTerminalReady;
    request({
      requestId: 22,
      documentEpoch: 3,
      openAttempt: 2,
      target: { profileId: "p1", workspaceId: "ws1", panelId: "panel1" },
      connectionGeneration: 1,
    });

    if (invalidation === "target-change") {
      socket.message({
        type: "state:updated",
        payload: {
          remoteClient: {
            id: "client-1",
            profileId: "p1",
            activeWorkspaceId: "ws1",
            activeSessionId: "ws1:panel2",
            workspaceGrid: null,
          },
          appState: { workspaces: [{ id: "ws1", panels: [{ id: "panel1" }, { id: "panel2" }] }] },
        },
      });
    } else {
      socket.close(1006);
    }

    expect(posted.filter((message) => message.type === "terminal-ready" && message.requestId === 22)).toEqual([
      expect.objectContaining({ ready: false, viewKind: "empty-state" }),
    ]);
    return vi.advanceTimersByTimeAsync(300).then(() => {
      expect(posted.filter((message) => message.type === "terminal-ready" && message.requestId === 22)).toHaveLength(1);
    });
  });

  it("invalidates the old request before rejecting a same-ID replacement", async () => {
    vi.useFakeTimers();
    const posted: Array<Record<string, unknown>> = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(JSON.parse(message)),
    };
    makeRemoteTransport();
    const socket = MockWebSocket.instances[0];
    socket.open();
    socket.message({
      type: "state:updated",
      payload: {
        remoteClient: {
          id: "client-1",
          profileId: "p1",
          activeWorkspaceId: "ws1",
          activeSessionId: "ws1:panel1",
          workspaceGrid: null,
        },
        appState: { workspaces: [{ id: "ws1", panels: [{ id: "panel1" }] }] },
      },
    });
    const request = (window as unknown as { __stridetermRemote: { requestTerminalReady(value: unknown): void } })
      .__stridetermRemote.requestTerminalReady;
    let respondToOld: ((ready: boolean, kind: string) => void) | undefined;
    window.addEventListener(
      "strideterm:remote-terminal-ready-request",
      (event) => {
        respondToOld = (event as CustomEvent<{ respond: (ready: boolean, kind: string) => void }>).detail.respond;
      },
      { once: true },
    );
    const original = {
      requestId: 20,
      documentEpoch: 3,
      openAttempt: 2,
      target: { profileId: "p1", workspaceId: "ws1", panelId: "panel1" },
      connectionGeneration: 1,
    };
    request(original);
    request({ ...original, target: { ...original.target, profileId: "other" } });
    expect(posted.at(-1)).toMatchObject({ type: "terminal-ready", requestId: 20, ready: false });

    respondToOld?.(true, "terminal");
    await vi.advanceTimersByTimeAsync(300);
    expect(
      posted.filter((message) => message.type === "terminal-ready" && message.requestId === 20 && message.ready),
    ).toHaveLength(0);
  });

  // `remoteClient` exactly as composePayload (electron/backend/remote-client-registry.ts) sends it: no
  // activeViewId, and activeSessionId is the server's record — "" after a workspace switch, and still
  // the closed panel's id after that tab is closed.
  function serverState(activeSessionId: string, panelIds: string[]) {
    return {
      remoteClient: { id: "client-1", profileId: "p1", activeWorkspaceId: "ws1", activeSessionId, workspaceGrid: null },
      appState: { workspaces: [{ id: "ws1", profileId: "p1", panels: panelIds.map((id) => ({ id })) }] },
    };
  }

  it.each([
    ["a workspace switch cleared the server's session", ""],
    ["the server still names a closed panel", "ws1:closed"],
  ])("tells the host no panel is selected when %s", (_case, activeSessionId) => {
    const posted: Array<Record<string, unknown>> = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(JSON.parse(message)),
    };
    makeRemoteTransport();
    const socket = MockWebSocket.instances[0];
    socket.open();
    socket.message({ type: "state:updated", payload: serverState(activeSessionId, ["panel1", "panel2"]) });
    expect(posted.filter((message) => message.type === "selection-changed").at(-1)).toEqual({
      type: "selection-changed",
      profileId: "p1",
      workspaceId: "ws1",
    });
  });

  it("tells the host the socket opened after refusing readiness while it was still connecting", async () => {
    vi.useFakeTimers();
    const posted: Array<Record<string, unknown>> = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(JSON.parse(message)),
    };
    globalThis.fetch = vi.fn(
      async () => ({ ok: true, json: async () => serverState("ws1:panel1", ["panel1"]) }) as Response,
    );
    const transport = makeRemoteTransport();
    const socket = MockWebSocket.instances[0];
    const connectedReports = () =>
      posted.filter((message) => message.type === "connection-state" && message.connected === true);
    // The HTTP bootstrap answers before the socket opens: the host hears "connected" for this generation.
    await transport.getState();
    expect(connectedReports()).toHaveLength(1);
    const request = (window as unknown as { __stridetermRemote: { requestTerminalReady(value: unknown): void } })
      .__stridetermRemote.requestTerminalReady;
    const challenge = {
      requestId: 31,
      documentEpoch: 1,
      openAttempt: 1,
      target: { profileId: "p1", workspaceId: "ws1", panelId: "panel1" },
      connectionGeneration: 1,
    };
    request(challenge);
    expect(posted.at(-1)).toMatchObject({ type: "terminal-ready", requestId: 31, ready: false });

    socket.open();
    // Without a second report the host never asks again: the refusal above stays the last word.
    expect(connectedReports()).toHaveLength(2);
    window.addEventListener(
      "strideterm:remote-terminal-ready-request",
      (event) =>
        (event as CustomEvent<{ respond: (ready: boolean, kind: string) => void }>).detail.respond(true, "terminal"),
      { once: true },
    );
    request({ ...challenge, requestId: 32 });
    expect(posted.at(-1)).toMatchObject({ type: "terminal-ready", requestId: 32, ready: true, viewKind: "terminal" });
  });

  it("sends state:sync with the bootstrap revision on first-connect open (closes the [bootstrap, open] window)", async () => {
    // The first WS is created synchronously at construction, before any bootstrap
    // — so its URL carries NO ?rev=. Bootstrap then records a revision; on the
    // first socket's open the client hands that revision off via state:sync so
    // the server catches it up on anything that changed in between.
    globalThis.fetch = vi.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          json: async () => ({ coreRevision: 7 }),
          headers: { get: () => null },
        }) as unknown as Response,
    ) as unknown as typeof fetch;

    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    // First socket URL was frozen before the revision existed → no ?rev=.
    expect(first.url).not.toContain("rev=");

    await transport.getState(); // records lastCoreRevision = 7 (socket still CONNECTING)
    // Nothing sent yet — the socket isn't open.
    expect(first.sent.map((r) => JSON.parse(r)).some((m) => m.type === "state:sync")).toBe(false);

    first.open();
    const sync = first.sent.map((r) => JSON.parse(r)).find((m) => m.type === "state:sync");
    expect(sync).toEqual({ type: "state:sync", rev: 7 });
  });

  it("revalidates GETs with If-None-Match and reuses the cached body on 304", async () => {
    let call = 0;
    const sentIfNoneMatch: (string | null)[] = [];
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers || {}) as Record<string, string>;
      sentIfNoneMatch.push(headers["If-None-Match"] ?? null);
      call += 1;
      if (call === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ hello: "world", coreRevision: 1 }),
          headers: { get: (k: string) => (k.toLowerCase() === "etag" ? '"v1"' : null) },
        } as unknown as Response;
      }
      // Second GET carries If-None-Match — respond 304 (no body).
      return {
        ok: false,
        status: 304,
        json: async () => ({}),
        headers: { get: () => null },
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const transport = makeRemoteTransport();
    const first = await transport.getState();
    const second = await transport.getState();

    expect(sentIfNoneMatch[0]).toBeNull(); // first request has nothing to revalidate
    expect(sentIfNoneMatch[1]).toBe('"v1"'); // second request offers the stored ETag
    expect(second).toEqual(first); // 304 → the cached body is reused
  });

  it("queues terminal messages while reconnecting and flushes them on open", () => {
    vi.useFakeTimers();
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.close(1006);

    transport.resizeTerminal("ws:pane", { cols: 100, rows: 30 });
    transport.writeTerminal("ws:pane", "x");
    vi.advanceTimersByTime(500);
    const second = MockWebSocket.instances[1];
    second.open();

    expect(second.sent.map((raw) => JSON.parse(raw).type)).toEqual(["terminal:resize", "terminal:input"]);
  });

  it("subscribeTerminals sends the complete set over the socket when open", () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    transport.subscribeTerminals(["ws1:a", "ws1:b"]);
    const sub = first.sent.map((raw) => JSON.parse(raw)).find((m) => m.type === "terminal:subscribe");
    expect(sub).toEqual({ type: "terminal:subscribe", sessionIds: ["ws1:a", "ws1:b"] });
  });

  it("defers a subscription sent before open, then delivers it once on open", () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    // Socket is still CONNECTING here.
    transport.subscribeTerminals(["ws1:a"]);
    expect(first.sent.filter((raw) => JSON.parse(raw).type === "terminal:subscribe")).toHaveLength(0);
    first.open();
    const subs = first.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === "terminal:subscribe");
    expect(subs).toEqual([{ type: "terminal:subscribe", sessionIds: ["ws1:a"] }]);
  });

  it("re-sends the terminal subscription verbatim after a reconnect", () => {
    vi.useFakeTimers();
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    transport.subscribeTerminals(["ws1:a"]);
    first.close(1006);
    vi.advanceTimersByTime(500);
    const second = MockWebSocket.instances[1];
    second.open();
    const subs = second.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === "terminal:subscribe");
    expect(subs).toContainEqual({ type: "terminal:subscribe", sessionIds: ["ws1:a"] });
  });

  it("re-sends the resource-interest set verbatim after a reconnect (server drops per-socket interests)", () => {
    vi.useFakeTimers();
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    transport.subscribeResources!(["git:ws1", "docker"]);
    expect(first.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: "resource:interest",
      resources: ["git:ws1", "docker"],
    });
    first.close(1006);
    vi.advanceTimersByTime(500);
    const second = MockWebSocket.instances[1];
    second.open();
    // The fresh socket has no interests server-side — the open handler must
    // re-declare the remembered set so invalidations are re-primed.
    const interests = second.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === "resource:interest");
    expect(interests).toEqual([{ type: "resource:interest", resources: ["git:ws1", "docker"] }]);
  });

  it("sends typed Git view interest over WS and restores the desired root on reconnect", async () => {
    vi.useFakeTimers();
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    await transport.gitInterest!({
      viewId: "pane-uuid-1",
      workspaceId: "ws-root-a",
      rootPath: "/repo/a",
      scope: "detail",
      active: true,
      generation: 1,
    });
    first.open();
    expect(first.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: "git:interest",
      viewId: "pane-uuid-1",
      workspaceId: "ws-root-a",
      rootPath: "/repo/a",
      scope: "detail",
      active: true,
      generation: 1,
    });
    expect(capturedUrls).toEqual([]); // web interest is no longer sent over HTTP

    first.close(1006);
    vi.advanceTimersByTime(500);
    const second = MockWebSocket.instances[1];
    second.open();
    expect(second.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: "git:interest",
      viewId: "pane-uuid-1",
      workspaceId: "ws-root-a",
      rootPath: "/repo/a",
      scope: "detail",
      active: true,
      generation: 1,
    });
  });

  it("sends no resource-interest on connect until a pane declares one", () => {
    const transport = makeRemoteTransport();
    void transport;
    const first = MockWebSocket.instances[0];
    first.open();
    expect(first.sent.filter((raw) => JSON.parse(raw).type === "resource:interest")).toHaveLength(0);
  });

  it("does not send any subscription on connect until the client subscribes (legacy mode)", () => {
    const transport = makeRemoteTransport();
    void transport;
    const first = MockWebSocket.instances[0];
    first.open();
    expect(first.sent.filter((raw) => JSON.parse(raw).type === "terminal:subscribe")).toHaveLength(0);
  });

  it("skips re-sending an identical subscription (review F10 — attention-sync noise)", () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    transport.subscribeTerminals(["ws1:a", "ws1:b"]);
    transport.subscribeTerminals(["ws1:a", "ws1:b"]); // identical → no wire traffic
    transport.subscribeTerminals(["ws1:a", "ws1:b"]);
    const subs = first.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === "terminal:subscribe");
    expect(subs).toHaveLength(1);
    // A genuinely different set still goes out.
    transport.subscribeTerminals(["ws1:a"]);
    const after = first.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === "terminal:subscribe");
    expect(after).toHaveLength(2);
    expect(after[1]).toEqual({ type: "terminal:subscribe", sessionIds: ["ws1:a"] });
  });

  it("terminal:removed forgets the id so an otherwise-identical re-subscribe is re-sent (finding 4)", () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    transport.subscribeTerminals(["ws1:a", "ws1:b"]);

    const removed: unknown[] = [];
    transport.onTerminalRemoved?.((payload) => removed.push(payload));

    // Server prunes ws1:a from this socket's routing and notifies. The client
    // must forget it AND fire the listener so the attention-sync layer resyncs.
    first.message({ type: "terminal:removed", payload: { sessionId: "ws1:a" } });
    expect(removed).toContainEqual({ sessionId: "ws1:a" });

    // Re-subscribing the SAME rendered set is no longer suppressed as identical:
    // the id was forgotten, so a recreated same-id pane streams again instead of
    // staying frozen behind the idempotence guard.
    transport.subscribeTerminals(["ws1:a", "ws1:b"]);
    const subs = first.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === "terminal:subscribe");
    expect(subs).toEqual([
      { type: "terminal:subscribe", sessionIds: ["ws1:a", "ws1:b"] },
      { type: "terminal:subscribe", sessionIds: ["ws1:a", "ws1:b"] },
    ]);
  });

  it("dispatches terminal:replay messages to onTerminalReplay listeners", () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    const replays: unknown[] = [];
    transport.onTerminalReplay((payload) => replays.push(payload));
    first.message({ type: "terminal:replay", payload: { sessionId: "ws1:a", data: "R", throughSeq: 3 } });
    expect(replays).toContainEqual({ sessionId: "ws1:a", data: "R", throughSeq: 3, connectionGeneration: 1 });
  });

  // review-code-quality-2026-07.md finding §2.2 (src/transport.ts:417-418):
  // handleWsMessage's JSON.parse had no try/catch, so a tunnel/proxy injecting
  // a non-JSON frame (an HTML error body) crashed the message handler and
  // silently dropped that frame's state/terminal update with no log.
  it("a malformed (non-JSON) WS frame is dropped without throwing, and does not affect later valid frames", () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    const states: unknown[] = [];
    transport.onStateUpdated((payload) => states.push(payload));

    expect(() => first.rawMessage("{not valid json")).not.toThrow();
    expect(states).toHaveLength(0);

    // A subsequent, well-formed frame on the SAME socket still gets through.
    first.message({ type: "state:updated", payload: { coreRevision: 1 } });
    expect(states).toHaveLength(1);
  });

  // The forEach-based dispatch used to abort the rest of a listener set the
  // moment one listener threw. A throwing listener must not silence its
  // siblings registered for the same event.
  it("one throwing terminal:data listener does not prevent sibling listeners from firing", () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    const seenBySecond: unknown[] = [];
    transport.onTerminalData(() => {
      throw new Error("listener boom");
    });
    transport.onTerminalData((payload) => seenBySecond.push(payload));

    expect(() => first.message({ type: "terminal:data", payload: { sessionId: "ws1:a", data: "hi" } })).not.toThrow();
    expect(seenBySecond).toContainEqual({ sessionId: "ws1:a", data: "hi" });
  });

  // Docker interactive shell: open/close are infrequent (once per tab) so they
  // POST like the log-stream methods; write/resize are per-keystroke frequent
  // so they ride the WS socket exactly like writeTerminal/resizeTerminal do.
  it("dockerShellOpen calls /api/docker/shell/open with the session/container payload", async () => {
    const transport = makeRemoteTransport();
    await transport.dockerShellOpen!({
      sessionId: "shell-1",
      containerId: "cnt-1",
      backendId: "host",
      contextName: "default",
      cols: 80,
      rows: 24,
    }).catch(() => {});
    expect(capturedUrls.some((u) => u.includes("/api/docker/shell/open"))).toBe(true);
    expect(capturedBodies).toContainEqual({
      sessionId: "shell-1",
      containerId: "cnt-1",
      backendId: "host",
      contextName: "default",
      cols: 80,
      rows: 24,
    });
  });

  it("dockerShellClose calls /api/docker/shell/close with the sessionId", async () => {
    const transport = makeRemoteTransport();
    await transport.dockerShellClose!({ sessionId: "shell-2" }).catch(() => {});
    expect(capturedUrls.some((u) => u.includes("/api/docker/shell/close"))).toBe(true);
    expect(capturedBodies).toContainEqual({ sessionId: "shell-2" });
  });

  it("dockerShellWrite sends docker:shell:write over the WS socket instead of an HTTP POST", async () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    await transport.dockerShellWrite!({ sessionId: "shell-3", data: "ls\n" });
    expect(first.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: "docker:shell:write",
      sessionId: "shell-3",
      data: "ls\n",
    });
    expect(capturedUrls.some((u) => u.includes("/api/docker/shell"))).toBe(false);
  });

  it("dockerShellResize sends docker:shell:resize over the WS socket", async () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    await transport.dockerShellResize!({ sessionId: "shell-4", cols: 100, rows: 30 });
    expect(first.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: "docker:shell:resize",
      sessionId: "shell-4",
      cols: 100,
      rows: 30,
    });
  });

  it("dispatches docker:shell:data and docker:shell:close messages to their listeners", () => {
    const transport = makeRemoteTransport();
    const first = MockWebSocket.instances[0];
    first.open();
    const dataEvents: unknown[] = [];
    const closeEvents: unknown[] = [];
    transport.onDockerShellData!((payload) => dataEvents.push(payload));
    transport.onDockerShellClose!((payload) => closeEvents.push(payload));

    first.message({ type: "docker:shell:data", payload: { sessionId: "shell-5", data: "$ " } });
    expect(dataEvents).toContainEqual({ sessionId: "shell-5", data: "$ " });

    first.message({ type: "docker:shell:close", payload: { sessionId: "shell-5", code: 0 } });
    expect(closeEvents).toContainEqual({ sessionId: "shell-5", code: 0 });
  });
});

/**
 * Regression guard for review-code-quality-2026-07.md finding 1.3 ("forgot the
 * remote mapping" bug class): a desktop preload method with no remote-transport
 * counterpart isn't a compile error, because `Transport` wraps `StridetermAPI`
 * in `Partial<>` for exactly this reason (some desktop methods legitimately
 * don't apply remotely). That means a genuinely missing mapping — like
 * gitCompareBranch, which HAD a working server route and desktop binding but
 * no remote fetchJson call — only ever surfaced as a runtime TypeError on a
 * real remote client.
 *
 * This test parses both object literals as text (no Electron import, so it
 * runs under plain jsdom) and asserts the only keys present in the desktop
 * API but absent from the remote transport are ones we've deliberately
 * decided don't apply remotely. Adding a new desktop-only preload method
 * requires a conscious addition to KNOWN_DESKTOP_ONLY_METHODS below — any
 * other gap fails the test instead of shipping silently.
 */
describe("remote transport API parity — no method silently missing its remote mapping", () => {
  // Keep in sync with any legitimately desktop-only additions. Each entry
  // documents WHY the remote transport doesn't (or doesn't yet) implement it.
  const KNOWN_DESKTOP_ONLY_METHODS = new Set([
    // GitLab issue creation and edits affect the remote project account, like GitHub issue writes.
    "createGitLabIssue",
    "updateGitLabIssue",
    "setGitLabIssueStatus",
    // Project Markdown uploads are desktop-only and bind to the local viewer's connection.
    "uploadGitLabIssueAttachment",
    "linkGitLabIssueToWorkspace",
    "unlinkGitLabIssueFromWorkspace",
    "verifyGiteaConnection",
    "saveGiteaConnection",
    "deleteGiteaConnection",
    // Desktop IPC uses a request ID; remote clients abort their HTTP request directly.
    "cancelGitHubCheckDetail",
    // Native OS integration with no remote-browser equivalent.
    "openTerminalPath",
    "pasteClipboardImageForTerminal",
    // Commander navigates local roots and copies between desktop panes. Its SFTP editor
    // also uses desktop IPC only, separate from the remote file browser's transfer API.
    "commanderParent",
    "commanderSftpCopy",
    "commanderForgetFolders",
    "sshFilePreview",
    "sshFileSaveText",
    // Uploads the desktop's clipboard screenshot; a remote client has no such file.
    "sshFilePasteImage",
    // The saved host book is a desktop resource, and discovery can require a desktop SSH prompt.
    "sshTmuxList",
    "sshTmuxPreview",
    "sshTmuxCancel",
    // Agent isolation and private registries: arming isolation, installing its prerequisites, answering for a sandbox
    // and connecting a registry are decisions for the machine that runs the agents, never for a browser or phone.
    "getSandboxStatus",
    "installSandboxPrerequisites",
    "listSandboxRequests",
    "decideSandboxRequest",
    "listSandboxDestinations",
    "setSandboxDestinationRule",
    "saveRegistryConnection",
    "deleteRegistryConnection",
    "testRegistryConnection",
    // Re-points an idle task's Worker/Judge at another agent: choosing what runs on the machine is decided there.
    "updateTaskSettings",
    // Credentials held for external systems: listing and removing them is a decision for the desktop user only.
    "listCredentials",
    "removeCredential",
    "removeOrphanCredentials",
    // Attaching profiles between desktops, host side: pairing and removing devices is decided at this machine only.
    "getPeerHostState",
    "setPeerHosting",
    "approvePeerPairing",
    "rejectPeerPairing",
    "removePeerDevice",
    "renamePeerDevice",
    "onPeersUpdated",
    "onPeerPairingProgress",
    // The device side: which desktops this one attaches and the windows bound to them are decided at this machine
    // only. The link (peerHttp, peerWs*) is carried by the main process for the window's own binding.
    "listPeerHosts",
    "refreshPeerHost",
    // Every profile's attachments on this machine: a phone stays confined to its profile.
    "attachmentListAll",
    // Copying a paired desktop's attachments into a local workspace writes this machine's disk from a local window.
    "listPeerAttachments",
    "startPeerAttachmentCopy",
    "cancelPeerAttachmentCopy",
    "onPeerAttachmentCopyFinished",
    "onPeerAttachmentCopyProgress",
    // A paired desktop's global note is read and written from a local window over the link only this machine holds.
    "getPeerGlobalNote",
    "savePeerGlobalNote",
    "undoPeerGlobalNote",
    "onPeerHostNoteChanged",
    "startPeerPairing",
    "cancelPeerPairing",
    "removePeerHost",
    "updatePeerHostAddress",
    "renamePeerHost",
    "acceptPeerHostVersion",
    "getWindowBackend",
    "getLocalProfilesOverview",
    "openPeerWindow",
    "activatePeerProfile",
    "activateLocalProfile",
    "setPeerWindowProfile",
    "setPeerWindowAttention",
    "setPeerWindowFontSize",
    "peerHttp",
    "peerWsOpen",
    "peerWsSend",
    "peerWsClose",
    "onPeerPairingResult",
    "onPeerPairingRetrying",
    "onPeerWsState",
    "onPeerWsMessage",
    "onSandboxDenied",
    "onSandboxDeniedSettled",
    "showSystemNotification",
    // Clicks from the system notification tray arrive through Electron preload;
    // the browser handles its own Web Notification click.
    "onNotificationOpenSession",
    "checkForUpdates",
    // The host's installed copy can only be updated from its desktop renderer.
    "getAppUpdateStatus",
    "downloadAppUpdate",
    "openAppUpdateRelease",
    "restartForAppUpdate",
    "onAppUpdateStatus",
    "browseDirectory",
    // Native picker of upload sources on the desktop's own disk.
    "browsePaths",
    "browseFile",
    "saveFile",
    "getNotificationMetrics",
    "closeTerminal",
    "listPlugins",
    "getPluginWorkspaceTemplate",
    // A paired phone can request its UI session, but only the local desktop user may pause or resume it.
    "setMobileDeviceRemoteUiPaused",
    // Electron multi-window management — a remote client is a single browser
    // tab, there is no OS-level window to create/close/focus.
    "getWindowId",
    "focusWindow",
    "createWindow",
    "closeWindow",
    "respondConfirmClose",
    "openDiffPopout",
    "getDiffPopoutInit",
    "openFilePopout",
    "getFilePopoutInit",
    "getPathForDroppedFile",
    // A Jira issue in its own desktop window; the issue detail hides the pop-out button without it.
    // A note in its own desktop window; the notes panel hides its pop-out button without it.
    "openNotePopout",
    "getNotePopoutInit",
    "openJiraIssuePopout",
    "getJiraIssuePopoutInit",
    "onNewWindowShortcut",
    "onMenuAction",
    "onConfirmCloseRequest",
    // Stands in for the Page Visibility API, which Electron pins to "visible"
    // while backgroundThrottling is disabled. A remote browser client has a
    // working visibilitychange and doesn't need the push.
    "onWindowVisibility",
    // Renderer-side logging writes into the Electron main-process log file,
    // which doesn't exist for a remote browser client. Always called via
    // optional chaining (api.logRenderer?.(...)) at every call site.
    "logRenderer",
    // Plain data, not an RPC method.
    "startupFlags",
    // review-code-quality-2026-07.md §1.3: agent prompts are a global (not
    // per-profile) resource; save/delete are intentionally desktop-IPC-only
    // (reset is the only remote-reachable prompt mutation). ReviewAgentTab
    // hides the edit/delete affordance when the transport is remote.
    "saveAgentPrompt",
    "deleteAgentPrompt",
    // The approval trail is the accountability record for a bypass that runs
    // on the DESKTOP. Reading it remotely is allowed and useful (GET
    // /api/approvals/audit-log, scoped to the caller's profile); erasing it
    // from a phone is not, for the same reason a remote client may not arm
    // `autoApprovePermissions` in the first place. remote-server.ts registers
    // no delete route, and the Approvals tab hides the delete controls when
    // the transport does not provide this method.
    "deleteApprovalAuditEntries",
    // A failed operation keeps its record and idempotency key until a person drops it on the desktop.
    "discardOperation",
    // Performance diagnostics rely on Electron process metrics
    // (app.getAppMetrics) and the webContents CPU profiler, which have no
    // remote-browser equivalent. The Performance panel is gated on the
    // transport advertising these, so it stays hidden on remote clients.
    "getPerformanceSnapshot",
    "addUsageAccountProfile",
    "removeUsageAccountProfile",
    // Usage checking and the local history it records are the desktop user's decisions about this machine.
    "updateAgentUsageSettings",
    "gitWorktreeCleanupPlan",
    "gitWorktreeCleanup",
    "listLocalDevServers",
    "fileContentSearch",
    "listAgentConversations",
    "listUsageHistorySeries",
    "queryUsageHistory",
    "openUsageHistory",
    "captureRendererCpuProfile",
    "revealCpuProfile",
    // Mobile pairing/device management (plan §10.5): Electron/desktop-only.
    // A remote HTTP client must never be able to pair/rename/revoke a mobile
    // device or read its own audit log/quota — that's the same boundary
    // remote-server.ts's sanitizeSettingsFromRemote already enforces for the
    // persisted mobile settings themselves. RemoteAccessDialog.vue hides the
    // Mobile tab entirely on a remote client (`!isRemote`), where the transport
    // does not advertise these methods (the WorkspaceDialog browseDirectory
    // v-if precedent), rather than showing controls that would silently no-op.
    "createMobilePairingInvitation",
    "cancelMobilePairingInvitation",
    "listMobileDevices",
    "renameMobileDevice",
    "revokeMobileDevice",
    // Clearing a revoked row from the list. Desktop-only for the same reason as the rest: the list
    // it edits is this installation's own state blob, not anything a remote client holds.
    "forgetMobileDevice",
    // Review 3 §P0.1: the human decision that activates a pairing, and its refusal. Desktop-only for
    // the same reason the rest of this group is — the pairing code being compared is derived from this
    // installation's own key material, and a remote client is not the party doing the comparing.
    "approveMobileDevice",
    "rejectMobileDevice",
    "listMobileDevicesAwaitingApproval",
    "updateMobileDeviceAllowlist",
    "setMobileEnabled",
    "setMobileRelayEnabled",
    "setMobileRelayRequireE2e",
    "getMobileRelayStatus",
    "refreshMobileConnectionHealth",
    "sendMobileTestPush",
    "queryMobileAuditLog",
    "onMobileStatus",
    "onMobileSessionStarted",
    "onMobilePairingProgress",
    "onMobileDeviceRevoked",
    // Browser sessions and authentication alerts are private to the desktop owner.
    "listRemoteSessions",
    "revokeRemoteSessions",
    "onRemoteAuthFailures",
    // Account (plan §8.2). Every one of these is desktop-only on purpose, and the reason is not
    // "not yet": signing in, paying and revoking are acts whose consequences land at THIS machine,
    // and a credential crossing a remote HTTP hop is a credential in one more place than it needs to
    // be. It used to say "a password" here, and there is no longer one to say it about — what crosses
    // now is a live sign-in code, which is worse rather than better.
    // `remote-server.ts` routes none of them — asserted separately in remote-server.test.ts.
    "getAccountState",
    "onAccountUpdated",
    // The passwordless sign-in, which is desktop-only for a sharper reason than the rest: the flow
    // holds a live sign-in code and a claim secret in the backend for a few minutes, and the manual
    // fallback carries the whole email link across one IPC hop. None of that belongs on a remote HTTP
    // transport, and the confirmation that redeems the code has to happen at the machine being signed
    // in.
    "accountBeginSignIn",
    "accountRetryOnlineBootstrap",
    "accountCancelOnlineBootstrap",
    "accountConfirmSignIn",
    "accountResendSignIn",
    "accountCancelSignIn",
    "accountReleaseSignInFlow",
    "accountSubmitSignInLink",
    "accountChangeLoginEmail",
    "accountClearPendingEmailChange",
    "accountDismissOwnerEmailNotice",
    "accountDismissRecoveryRefused",
    "accountEnrolInstallation",
    "accountStartTrial",
    "accountRefreshOverview",
    "accountOpenCheckout",
    "accountCopyCheckoutUrl",
    "accountOpenBillingPortal",
    "accountRevoke",
    "accountAcknowledgeNotice",
    "accountSignOut",
    "accountDelete",
    "accountSubmitDiagnostics",
    "accountExportDiagnostics",
    // Attaching Projects changes the saved GitHub account configuration.
    "manageGitHubProject",
    "setGitHubPullRequestFollow",
    "setGitLabMergeRequestFollow",
    "cleanupGitHubReviewWorktree",
    "syncGitHubInlineReview",
    "previewGitHubStackBase",
    "retryGitHubStackRegistration",
    // PR metadata writes use the same desktop-only policy as issue metadata updates.
    "githubUpdatePullRequestLabels",
    "githubUpdatePullRequestAssignees",
    "githubRequestPullRequestReviewer",
    "runGitHubActionsCommand",
    "runGitLabProjectPipeline",
    "retryGitLabProjectPipeline",
    "cancelGitLabProjectPipeline",
    "setGitHubProjectCardField",
    "setGitHubIssueState",
    "updateGitHubIssue",
    "setGitHubIssueStatus",
    "createGitHubIssue",
    // Attachments go through the host's own `gh` login, so adding them and asking about that login stay desktop only.
    "getGitHubCliStatus",
    "addGitHubIssueAttachments",
    "linkGitHubIssue",
    "unlinkGitHubIssue",
    // Jira auth/configuration and workspace/task mutations remain desktop-only; issue writes (comment,
    // status, assign, worklog, link) go through the remote preview/execute routes. The one remote workspace bootstrap is
    // profile-scoped and explicitly denied to paired mobile sessions.
    "previewJiraTaskContext",
    "getJiraTaskContext",
    "attachJiraIssueToWorkspace",
    "detachJiraIssueFromWorkspace",
    "saveJiraCommentDraft",
    "listJiraCommentDrafts",
    "deleteJiraCommentDraft",
    "saveJiraConnection",
    "deleteJiraConnection",
    "verifyJiraConnection",
    "updateJiraConnectionMetadata",
    "setJiraCommentAttribution",
    "setJiraAgentAttachmentLimits",
    "getJiraRepoBindingPreference",
    "saveJiraQuery",
    "deleteJiraQuery",
    "listJiraFavoriteFilters",
    "getJiraSavedFilter",
    // Connection verification may mint temporary credentials and attachment writes target local files.
    "testJiraConnection",
    "saveJiraIssueAttachment",
    "uploadJiraIssueAttachment",
  ]);

  function extractDesktopApiKeys(): string[] {
    const preloadSrc = readFileSync(resolve(process.cwd(), "electron/preload.cts"), "utf8");
    const start = preloadSrc.indexOf('exposeInMainWorld("strideterm", {');
    const end = preloadSrc.indexOf("} satisfies StridetermAPI);", start);
    if (start < 0 || end < 0) throw new Error("Could not locate the strideterm API object literal in preload.cts");
    const body = preloadSrc.slice(start, end);
    const keys = new Set<string>();
    for (const m of body.matchAll(/^ {2}([a-zA-Z_$][\w$]*)[:,]/gm)) keys.add(m[1]);
    return [...keys];
  }

  it("every desktop API key is either remote-mapped or an acknowledged desktop-only method", () => {
    (window as unknown as Record<string, unknown>).StridetermHost = {};
    const desktopKeys = extractDesktopApiKeys();
    expect(desktopKeys.length).toBeGreaterThan(50); // sanity check the regex actually matched something

    const transport = makeRemoteTransport() as unknown as Record<string, unknown>;
    const remoteKeys = new Set(Object.keys(transport));

    const unmapped = desktopKeys.filter((key) => !remoteKeys.has(key) && !KNOWN_DESKTOP_ONLY_METHODS.has(key));
    expect(unmapped).toEqual([]);
  });

  it("KNOWN_DESKTOP_ONLY_METHODS doesn't accumulate stale entries that are now mapped", () => {
    (window as unknown as Record<string, unknown>).StridetermHost = {};
    const transport = makeRemoteTransport() as unknown as Record<string, unknown>;
    const remoteKeys = new Set(Object.keys(transport));
    const stale = [...KNOWN_DESKTOP_ONLY_METHODS].filter((key) => remoteKeys.has(key));
    expect(stale).toEqual([]);
  });
});

describe("remote transport — agent isolation and registries", () => {
  it("has no method to arm isolation, answer for a sandbox or connect a registry", () => {
    const transport = makeRemoteTransport() as unknown as Record<string, unknown>;
    for (const method of [
      "getSandboxStatus",
      "installSandboxPrerequisites",
      "listSandboxRequests",
      "decideSandboxRequest",
      "listSandboxDestinations",
      "setSandboxDestinationRule",
      "saveRegistryConnection",
      "deleteRegistryConnection",
      "testRegistryConnection",
      "listCredentials",
      "removeCredential",
      "removeOrphanCredentials",
      "getPeerHostState",
      "setPeerHosting",
      "approvePeerPairing",
      "rejectPeerPairing",
      "removePeerDevice",
      "renamePeerDevice",
      "onPeersUpdated",
      "onPeerPairingProgress",
      "listPeerHosts",
      "refreshPeerHost",
      "listPeerAttachments",
      "startPeerAttachmentCopy",
      "cancelPeerAttachmentCopy",
      "onPeerAttachmentCopyFinished",
      "onPeerAttachmentCopyProgress",
      "getPeerGlobalNote",
      "savePeerGlobalNote",
      "undoPeerGlobalNote",
      "onPeerHostNoteChanged",
      "startPeerPairing",
      "cancelPeerPairing",
      "removePeerHost",
      "updatePeerHostAddress",
      "renamePeerHost",
      "acceptPeerHostVersion",
      "getWindowBackend",
      "getLocalProfilesOverview",
      "openPeerWindow",
      "activatePeerProfile",
      "activateLocalProfile",
      "setPeerWindowProfile",
      "setPeerWindowAttention",
      "setPeerWindowFontSize",
      "peerHttp",
      "peerWsOpen",
      "peerWsSend",
      "peerWsClose",
      "onPeerPairingResult",
      "onPeerPairingRetrying",
      "onPeerWsState",
      "onPeerWsMessage",
    ]) {
      expect(transport[method], method).toBeUndefined();
    }
  });
});

describe("remote transport — Jira agent attachment limits", () => {
  it("has no setter, so a remote client cannot change them", () => {
    expect((makeRemoteTransport() as unknown as Record<string, unknown>).setJiraAgentAttachmentLimits).toBeUndefined();
  });
});

describe("remote transport — Jira comment attribution", () => {
  it("has no setter, so a remote client cannot change it", () => {
    expect((makeRemoteTransport() as unknown as Record<string, unknown>).setJiraCommentAttribution).toBeUndefined();
  });
});

describe("electron transport — sidebar notes", () => {
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).strideterm;
  });

  it("passes reactive notes payloads to the preload as cloneable objects", async () => {
    const invoke = async (payload: unknown) => structuredClone(payload);
    (window as unknown as Record<string, unknown>).strideterm = {
      listSidebarNotes: invoke,
      saveSidebarNote: invoke,
      undoSidebarNote: invoke,
      deleteSidebarNote: invoke,
      setSidebarNoteColor: invoke,
      saveInstallationNote: invoke,
      undoInstallationNote: invoke,
    };

    const transport = createTransport();
    const scope = { profileId: "default", workspaceId: "demo" };
    const undo = { ...scope, id: "note", expectedRevision: 1 };
    const save = { ...undo, text: "Note" };
    await expect(transport.listSidebarNotes!(reactive(scope))).resolves.toEqual(scope);
    await expect(transport.saveSidebarNote!(reactive(save))).resolves.toEqual(save);
    await expect(transport.undoSidebarNote!(reactive(undo))).resolves.toEqual(undo);
    await expect(transport.deleteSidebarNote!(reactive(undo))).resolves.toEqual(undo);
    const colour = { ...scope, id: "note", color: "red" as const };
    await expect(transport.setSidebarNoteColor!(reactive(colour))).resolves.toEqual(colour);
    await expect(transport.saveInstallationNote!(reactive({ text: "Note", expectedRevision: 0 }))).resolves.toEqual({
      text: "Note",
      expectedRevision: 0,
    });
    await expect(transport.undoInstallationNote!(reactive({ expectedRevision: 1 }))).resolves.toEqual({
      expectedRevision: 1,
    });
  });
});

describe("electron transport — performance diagnostics validation", () => {
  const validSnapshot = {
    sampledAt: 1,
    intervalMs: 2000,
    warmingUp: false,
    currentRendererPid: 10,
    totalCpuPercent: 12,
    totalWorkingSetKb: 100,
    systemMemory: { totalKb: 16000, freeKb: 4000 },
    processes: [{ pid: 10, type: "Tab", creationTime: 5, cpuPercent: 12, workingSetKb: 100, isCurrentRenderer: true }],
  };

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).strideterm;
  });

  function stubElectron(overrides: Record<string, unknown>): void {
    (window as unknown as Record<string, unknown>).strideterm = overrides;
  }

  it("passes a valid snapshot through unchanged", async () => {
    stubElectron({ getPerformanceSnapshot: async () => validSnapshot });
    const transport = createTransport();
    expect(transport.isRemote).toBe(false);
    await expect(transport.getPerformanceSnapshot!()).resolves.toEqual(validSnapshot);
  });

  it("rejects a malformed snapshot with a controlled error", async () => {
    // Missing required `processes` / wrong types → schema.parse throws.
    stubElectron({ getPerformanceSnapshot: async () => ({ sampledAt: "nope" }) });
    const transport = createTransport();
    await expect(transport.getPerformanceSnapshot!()).rejects.toThrow();
  });

  it("validates the CPU profile capture result", async () => {
    stubElectron({
      captureRendererCpuProfile: async () => ({ ok: true, path: "/logs/x.cpuprofile", durationMs: 6000 }),
    });
    const transport = createTransport();
    await expect(transport.captureRendererCpuProfile!()).resolves.toEqual({
      ok: true,
      path: "/logs/x.cpuprofile",
      durationMs: 6000,
    });
  });
});

describe("notification:target-removed — transport boundary validation", () => {
  describe("remote transport", () => {
    let originalWebSocket: typeof globalThis.WebSocket;
    let originalFetch: typeof globalThis.fetch;

    beforeEach(() => {
      MockWebSocket.instances.length = 0;
      originalWebSocket = globalThis.WebSocket;
      originalFetch = globalThis.fetch;
      globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
      globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }) as Response);
    });

    afterEach(() => {
      globalThis.WebSocket = originalWebSocket;
      globalThis.fetch = originalFetch;
    });

    function connected(): { transport: ReturnType<typeof createRemoteTransport>; socket: MockWebSocket } {
      const transport = makeRemoteTransport();
      const socket = MockWebSocket.instances[MockWebSocket.instances.length - 1];
      socket.open();
      return { transport, socket };
    }

    it("dispatches a well-formed workspace removal", () => {
      const { transport, socket } = connected();
      const seen: unknown[] = [];
      transport.onNotificationTargetRemoved((event) => seen.push(event));

      socket.message({
        type: "notification:target-removed",
        payload: { target: "workspace", workspaceId: "ws-1", profileId: "default" },
      });

      expect(seen).toEqual([{ target: "workspace", workspaceId: "ws-1", profileId: "default" }]);
    });

    it("dispatches a well-formed view removal", () => {
      const { transport, socket } = connected();
      const seen: unknown[] = [];
      transport.onNotificationTargetRemoved((event) => seen.push(event));

      socket.message({
        type: "notification:target-removed",
        payload: { target: "view", workspaceId: "ws-1", viewId: "ws-1:a", profileId: "work" },
      });

      expect(seen).toEqual([{ target: "view", workspaceId: "ws-1", viewId: "ws-1:a", profileId: "work" }]);
    });

    // Dropping it here rather than downstream matters: a payload with an empty
    // or missing workspaceId reaching the store would delete the wrong history.
    it("drops a malformed payload instead of dispatching it", () => {
      const { transport, socket } = connected();
      const seen: unknown[] = [];
      transport.onNotificationTargetRemoved((event) => seen.push(event));

      socket.message({ type: "notification:target-removed", payload: { target: "workspace", workspaceId: "" } });
      socket.message({ type: "notification:target-removed", payload: { target: "view", workspaceId: "ws-1" } });
      socket.message({ type: "notification:target-removed", payload: null });

      expect(seen).toEqual([]);
    });
  });

  describe("electron transport", () => {
    afterEach(() => {
      delete (window as unknown as Record<string, unknown>).strideterm;
    });

    function stubElectron(): (payload: unknown) => void {
      let bridged: ((payload: unknown) => void) | null = null;
      (window as unknown as Record<string, unknown>).strideterm = {
        onNotificationTargetRemoved: (handler: (payload: unknown) => void) => {
          bridged = handler;
        },
      };
      return (payload: unknown) => bridged?.(payload);
    }

    it("subscribes through the preload bridge and dispatches a valid event", () => {
      const emitFromMain = stubElectron();
      const transport = createTransport();
      const seen: unknown[] = [];
      transport.onNotificationTargetRemoved((event) => seen.push(event));

      emitFromMain({ target: "workspace", workspaceId: "ws-1", profileId: "default" });

      expect(seen).toEqual([{ target: "workspace", workspaceId: "ws-1", profileId: "default" }]);
    });

    it("drops a malformed event", () => {
      const emitFromMain = stubElectron();
      const transport = createTransport();
      const seen: unknown[] = [];
      transport.onNotificationTargetRemoved((event) => seen.push(event));

      emitFromMain({ target: "workspace", workspaceId: "ws-1", profileId: "default", viewId: "extra" });
      emitFromMain("not an object");

      expect(seen).toEqual([]);
    });
  });
});

describe("azure:closed-pr-cleanup:finished — transport boundary validation", () => {
  // The two shapes runtime.ts cleanupAzureClosedPullRequests emits.
  const finished = {
    runId: "run-1",
    parentWorkspaceId: "azure-root",
    profileId: "default",
    finishedAt: "2026-10-14T10:00:00.000Z",
    result: {
      deleted: 1,
      skipped: [{ workspaceId: "pr-2", name: "PR 2", reason: "PR is still active." }],
      errors: [{ workspaceId: "pr-3", name: "PR 3", error: "Could not verify PR status: Azure unavailable" }],
    },
  };
  const failed = {
    runId: "run-2",
    parentWorkspaceId: "azure-root",
    profileId: "default",
    finishedAt: "2026-10-14T10:00:01.000Z",
    error: "malformed PR status",
  };
  const malformed = [
    { parentWorkspaceId: "azure-root", profileId: "default" },
    { ...failed, runId: "" },
    { ...failed, finishedAt: undefined },
    { parentWorkspaceId: "", profileId: "default", error: "x" },
    { ...finished, result: { deleted: 1, skipped: [] } },
    null,
  ];

  it("remote transport dispatches both outcomes and drops a malformed one", () => {
    const originalWebSocket = globalThis.WebSocket;
    const originalFetch = globalThis.fetch;
    MockWebSocket.instances.length = 0;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }) as Response);
    try {
      const transport = makeRemoteTransport();
      const socket = MockWebSocket.instances[MockWebSocket.instances.length - 1];
      socket.open();
      const seen: unknown[] = [];
      transport.onAzureClosedPrCleanupFinished((event) => seen.push(event));

      for (const payload of [finished, failed, ...malformed]) {
        socket.message({ type: "azure:closed-pr-cleanup:finished", payload });
      }

      expect(seen).toEqual([finished, failed]);
    } finally {
      globalThis.WebSocket = originalWebSocket;
      globalThis.fetch = originalFetch;
    }
  });

  it("electron transport subscribes through the preload bridge with the same validation", () => {
    let bridged: ((payload: unknown) => void) | null = null;
    (window as unknown as Record<string, unknown>).strideterm = {
      onAzureClosedPrCleanupFinished: (handler: (payload: unknown) => void) => {
        bridged = handler;
      },
    };
    const emitFromMain = (payload: unknown) => bridged?.(payload);
    try {
      const transport = createTransport();
      const seen: unknown[] = [];
      transport.onAzureClosedPrCleanupFinished((event) => seen.push(event));

      for (const payload of [finished, failed, ...malformed]) emitFromMain(payload);

      expect(seen).toEqual([finished, failed]);
    } finally {
      delete (window as unknown as Record<string, unknown>).strideterm;
    }
  });
});

describe("closed-pr-cleanup:finished — transport boundary validation", () => {
  const finished = {
    provider: "gitlab",
    runId: "run-1",
    parentWorkspaceId: "gitlab-root",
    profileId: "default",
    finishedAt: "2026-10-14T10:00:00.000Z",
    result: {
      deleted: 1,
      skipped: [{ workspaceId: "mr-2", name: "MR 2", reason: "Pull request is still active." }],
      errors: [],
    },
  };
  const failed = {
    provider: "gitlab",
    runId: "run-2",
    parentWorkspaceId: "gitlab-root",
    profileId: "default",
    finishedAt: "2026-10-14T10:00:01.000Z",
    error: "GitLab unavailable",
  };
  const malformed = [
    // The legacy Azure shape has no provider: it belongs on the Azure channel only.
    { ...failed, provider: undefined },
    { ...failed, provider: "bitbucket" },
    { ...failed, runId: "" },
    { ...finished, result: { deleted: 1, skipped: [] } },
    null,
  ];

  it("remote transport dispatches both outcomes and drops a malformed one", () => {
    const originalWebSocket = globalThis.WebSocket;
    const originalFetch = globalThis.fetch;
    MockWebSocket.instances.length = 0;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }) as Response);
    try {
      const transport = makeRemoteTransport();
      const socket = MockWebSocket.instances[MockWebSocket.instances.length - 1];
      socket.open();
      const seen: unknown[] = [];
      const azureSeen: unknown[] = [];
      transport.onClosedPrCleanupFinished((event) => seen.push(event));
      transport.onAzureClosedPrCleanupFinished((event) => azureSeen.push(event));

      for (const payload of [finished, failed, ...malformed]) {
        socket.message({ type: "closed-pr-cleanup:finished", payload });
      }

      expect(seen).toEqual([finished, failed]);
      expect(azureSeen).toEqual([]);
    } finally {
      globalThis.WebSocket = originalWebSocket;
      globalThis.fetch = originalFetch;
    }
  });

  it("electron transport subscribes through the preload bridge with the same validation", () => {
    let bridged: ((payload: unknown) => void) | null = null;
    (window as unknown as Record<string, unknown>).strideterm = {
      onClosedPrCleanupFinished: (handler: (payload: unknown) => void) => {
        bridged = handler;
      },
    };
    const emitFromMain = (payload: unknown) => bridged?.(payload);
    try {
      const transport = createTransport();
      const seen: unknown[] = [];
      transport.onClosedPrCleanupFinished((event) => seen.push(event));

      for (const payload of [finished, failed, ...malformed]) emitFromMain(payload);

      expect(seen).toEqual([finished, failed]);
    } finally {
      delete (window as unknown as Record<string, unknown>).strideterm;
    }
  });
});

/**
 * What a failed remote request actually says to the person holding the phone.
 *
 * THE BUG THESE PIN. `request()` passed `await response.text()` — the whole HTTP response body — as
 * the error's `rawMessage`, and any status without its own branch fell through to
 * `message = rawMessage`. The server answers every failure as `{"error":"<sentence>"}` (see `json()`
 * in electron/backend/remote-server.ts), so the workspace banner rendered the raw envelope, braces
 * and quotes included, as a single unbreakable token. On a phone that is three faults at once: it
 * reads as leaked plumbing, it stretches the hero sideways because the token cannot wrap, and the
 * only actionable words in it are buried in punctuation.
 *
 * The case that surfaced it is the 403 below — the server refusing a profile switch inside a mobile
 * session, which is by design and is not a fault at all.
 */
describe("remote transport failure messages", () => {
  let originalFetch: typeof globalThis.fetch;
  let originalWebSocket: typeof globalThis.WebSocket;

  function respondWith(status: number, body: string) {
    globalThis.fetch = vi.fn(
      async () =>
        ({
          ok: status >= 200 && status < 300,
          status,
          text: async () => body,
          json: async () => JSON.parse(body || "{}"),
          headers: { get: () => null },
        }) as unknown as Response,
    );
  }

  /** The error one request threw, with the fields the UI reads. */
  async function failureOf(status: number, body: string) {
    respondWith(status, body);
    const transport = makeRemoteTransport();
    try {
      await transport.getState();
      throw new Error("expected the request to fail");
    } catch (error) {
      return error as Error & { statusCode: number; hint: string; rawMessage: string };
    }
  }

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
  });

  it("unwraps the server's {error} envelope instead of showing it", async () => {
    const failure = await failureOf(409, '{"error":"That workspace is already open elsewhere."}');
    expect(failure.message).toBe("That workspace is already open elsewhere.");
    // The shape the banner used to render, and the reason it stretched the page.
    expect(failure.message).not.toContain("{");
    expect(failure.message).not.toContain('"error"');
  });

  it("turns the mobile profile-switch refusal into an instruction, not an error", async () => {
    const failure = await failureOf(403, '{"error":"Mobile sessions cannot switch profiles"}');
    // It is not a fault: a session's ticket is minted for one profile on purpose. So the banner says
    // what is true and where the switch actually lives, rather than reporting a failure.
    expect(failure.message).toBe("This session is tied to one profile.");
    expect(failure.hint).toContain("strIDEterm app");
  });

  it("keeps a hint attached to the statuses a person can act on", async () => {
    expect((await failureOf(401, '{"error":"no session"}')).hint).toContain("Open this terminal again");
    expect((await failureOf(503, "")).hint).toContain("come back on its own");
  });

  it("leaves a non-JSON body exactly as it was", async () => {
    // A proxy's HTML page, a plain-text body, a gateway's own words: none of those are the envelope
    // this unwraps, and mangling them would lose the only information there is.
    const failure = await failureOf(500, "upstream connect error");
    expect(failure.message).toBe("upstream connect error");
  });

  it("a body that starts like JSON and is not falls back to the raw text", async () => {
    const failure = await failureOf(500, '{"error": truncated');
    expect(failure.message).toBe('{"error": truncated');
  });

  it("an empty body still says something", async () => {
    const failure = await failureOf(418, "");
    expect(failure.message).toBe("Remote connection failed.");
  });

  it("carries the hint to the request-issue listeners the banner reads, without reporting a disconnect", async () => {
    respondWith(403, '{"error":"Mobile sessions cannot switch profiles"}');
    const transport = makeRemoteTransport();
    const states: Array<{ connected: boolean; message?: string; hint?: string }> = [];
    const issues: Array<{ message: string; hint: string; code: number }> = [];
    transport.onConnectionState((state) => states.push(state));
    transport.onRequestIssue!((issue) => issues.push(issue));
    await transport.getState().catch(() => {});

    // The store reads the hint from here — a message that arrived without one would leave the
    // banner saying what happened and not what to do, which is where this started.
    expect(issues).toEqual([
      { message: "This session is tied to one profile.", hint: expect.stringContaining("strIDEterm app"), code: 403 },
    ]);
    // A refusal is the desktop answering: the connection is fine, and saying otherwise cleared the
    // terminal's readiness proof and told the phone its transport had dropped.
    expect(states.filter((state) => !state.connected)).toEqual([]);
  });

  it("lets a pending detail retry silently without masking real errors or other requests", async () => {
    const transport = makeRemoteTransport();
    const issues: unknown[] = [];
    transport.onRequestIssue!((issue) => issues.push(issue));
    respondWith(404, '{"error":"Resource not available yet"}');
    await expect(transport.fetchResourceDetail!("git:ws")).rejects.toMatchObject({ statusCode: 404 });
    expect(issues).toEqual([]);

    await transport.getState().catch(() => {});
    expect(issues).toHaveLength(1);
    respondWith(404, '{"error":"Workspace removed"}');
    await expect(transport.fetchResourceDetail!("git:ws")).rejects.toThrow("Workspace removed");
    expect(issues).toHaveLength(2);
    respondWith(403, '{"error":"Not available to a mobile session"}');
    await expect(transport.fetchResourceDetail!("git:ws")).rejects.toMatchObject({ statusCode: 403 });
    expect(issues).toHaveLength(3);
  });

  it("a quiet repository list leaves its failure to the field, and the default still reports it", async () => {
    respondWith(500, '{"error":"GitHub did not answer"}');
    const transport = makeRemoteTransport();
    const issues: unknown[] = [];
    transport.onRequestIssue!((issue) => issues.push(issue));
    await expect(transport.githubQuickFixListRepos!({ connectionId: "gh" }, { quiet: true })).rejects.toThrow(
      "GitHub did not answer",
    );
    expect(issues).toEqual([]);
    await transport.githubQuickFixListRepos!({ connectionId: "gh" }).catch(() => {});
    expect(issues).toHaveLength(1);
  });
});

describe("host connection-state dedupe and session-lost reason", () => {
  let originalFetch: typeof globalThis.fetch;
  let originalWebSocket: typeof globalThis.WebSocket;
  let originalVisibilityState: PropertyDescriptor | undefined;
  type Bridge = { suspend(): void; resume(): void; isSuspended(): boolean; isSessionLost(): boolean };
  const bridge = () => (window as unknown as Record<string, Bridge>).__stridetermRemote;

  beforeEach(() => {
    MockWebSocket.instances.length = 0;
    originalVisibilityState = Object.getOwnPropertyDescriptor(document, "visibilityState");
    originalFetch = globalThis.fetch;
    originalWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }) as Response);
  });

  afterEach(() => {
    (window as unknown as Record<string, { suspend?: () => void } | undefined>).__stridetermRemote?.suspend?.();
    delete (window as unknown as Record<string, unknown>).StridetermHost;
    if (originalVisibilityState) Object.defineProperty(document, "visibilityState", originalVisibilityState);
    else Reflect.deleteProperty(document, "visibilityState");
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
    vi.useRealTimers();
  });

  function hostMessages(posted: string[], type: string) {
    return posted.map((message) => JSON.parse(message)).filter((message) => message.type === type);
  }

  it("does not tell the host it is connected from an HTTP reply that lands while suspended", async () => {
    // A reply that resolves after the suspend made the host believe a backgrounded page was
    // connected, which caused false "resume stalled" re-bootstraps.
    vi.useFakeTimers();
    const posted: string[] = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(message),
    };
    let release: (response: Response) => void = () => {};
    globalThis.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const transport = makeRemoteTransport();
    transport.onConnectionState(() => {});
    const pending = transport.getState();
    bridge().suspend();
    const before = hostMessages(posted, "connection-state").length;
    release({ ok: true, json: async () => ({}) } as Response);
    await pending.catch(() => {});
    const after = hostMessages(posted, "connection-state");
    expect(after).toHaveLength(before);
    expect(after.at(-1)).toMatchObject({ connected: false });
  });

  it("sends foreground presence immediately and while visible, and none once suspended", async () => {
    vi.useFakeTimers();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage: () => {} };
    const transport = makeRemoteTransport();
    transport.onConnectionState(() => {});
    const socket = MockWebSocket.instances[0];
    socket.open();
    expect(socket.sent.filter((m) => JSON.parse(m).type === "client:presence")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket.sent.filter((m) => JSON.parse(m).type === "client:presence")).toHaveLength(2);
    bridge().suspend();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(socket.sent.filter((m) => JSON.parse(m).type === "client:presence")).toHaveLength(2);
  });

  it("does not send initial foreground presence when the native-host page is hidden", () => {
    vi.useFakeTimers();
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage: () => {} };
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    makeRemoteTransport();
    const socket = MockWebSocket.instances[0];
    socket.open();
    expect(socket.sent.filter((m) => JSON.parse(m).type === "client:presence")).toHaveLength(0);
  });

  it("does not send foreground presence for a browser client without the native host", () => {
    vi.useFakeTimers();
    makeRemoteTransport();
    const socket = MockWebSocket.instances[0];
    socket.open();
    expect(socket.sent.filter((m) => JSON.parse(m).type === "client:presence")).toHaveLength(0);
  });

  it("sends an immediate presence after resuming a suspended native-host socket", () => {
    (window as unknown as Record<string, unknown>).StridetermHost = { postMessage: () => {} };
    const transport = makeRemoteTransport();
    transport.onConnectionState(() => {});
    const first = MockWebSocket.instances[0];
    first.open();
    const presenceCount = () =>
      MockWebSocket.instances.reduce(
        (count, socket) =>
          count + socket.sent.filter((message) => JSON.parse(message).type === "client:presence").length,
        0,
      );
    expect(presenceCount()).toBe(1);
    bridge().suspend();
    bridge().resume();
    const resumed = MockWebSocket.instances.at(-1)!;
    resumed.open();
    expect(presenceCount()).toBe(2);
  });

  it.each([
    ["device revoked", "revoked"],
    ["idle-expired", "expired"],
    ["absolute-expired", "expired"],
    ["session expired", "expired"],
    ["unauthorized", "unauthorized"],
    ["temporarily-paused", "temporarily-paused"],
    ["some other server text with /secret/path", "unknown"],
  ])("reports a server close reason %j to the host as the allowlisted %s", (closeReason, expected) => {
    const posted: string[] = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(message),
    };
    const transport = makeRemoteTransport();
    transport.onConnectionState(() => {});
    MockWebSocket.instances[0].open();
    MockWebSocket.instances[0].close(1008, closeReason);
    expect(hostMessages(posted, "session-lost")).toEqual([{ type: "session-lost", reason: expected }]);
  });

  it("shows a temporary pause message to the remote renderer", () => {
    const states: Array<{ connected: boolean; message?: string }> = [];
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => states.push(state));
    MockWebSocket.instances[0].open();
    MockWebSocket.instances[0].close(1008, "temporarily-paused");
    expect(states.at(-1)).toMatchObject({
      connected: false,
      message: "Remote UI access is temporarily paused on the desktop.",
    });
  });

  it("latches an HTTP temporary-pause denial and reports its stable host reason", async () => {
    vi.useFakeTimers();
    const posted: string[] = [];
    const states: Array<{ connected: boolean; message?: string }> = [];
    (window as unknown as Record<string, unknown>).StridetermHost = {
      postMessage: (message: string) => posted.push(message),
    };
    globalThis.fetch = vi.fn(
      async () =>
        ({
          ok: false,
          status: 423,
          text: async () => "Remote UI access is temporarily paused on the desktop.",
        }) as Response,
    );
    const transport = makeRemoteTransport();
    transport.onConnectionState((state) => states.push(state));
    MockWebSocket.instances[0].open();

    await expect(transport.getState()).rejects.toThrow("Remote UI access is temporarily paused on the desktop.");

    expect(bridge().isSessionLost()).toBe(true);
    expect(hostMessages(posted, "session-lost")).toEqual([{ type: "session-lost", reason: "temporarily-paused" }]);
    expect(states.at(-1)).toMatchObject({
      connected: false,
      message: "Remote UI access is temporarily paused on the desktop.",
    });
    const socketCount = MockWebSocket.instances.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(MockWebSocket.instances).toHaveLength(socketCount);
    expect(posted.map((message) => JSON.parse(message)).filter((message) => message.type === "session-lost")).toEqual([
      { type: "session-lost", reason: "temporarily-paused" },
    ]);
  });
});

describe("operation:finished — transport boundary validation", () => {
  const finished = {
    operationId: "op-1",
    kind: "task.provision",
    profileId: "default",
    workspaceId: "ws-task",
    finishedAt: "2026-10-17T10:00:00.000Z",
    result: { workspaceId: "ws-task", awaitingUserInTerminal: ["worker"] },
  };
  const failed = {
    operationId: "op-2",
    kind: "task.provision",
    profileId: "default",
    finishedAt: "2026-10-17T10:00:01.000Z",
    error: { code: "checkout_conflict", message: "Branch exists" },
  };
  const malformed = [
    { ...failed, operationId: "" },
    { ...failed, error: "plain string" },
    { ...finished, extra: true },
    { ...finished, result: "nope" },
    null,
  ];

  it("remote transport dispatches both outcomes and drops a malformed one", () => {
    const originalWebSocket = globalThis.WebSocket;
    const originalFetch = globalThis.fetch;
    MockWebSocket.instances.length = 0;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }) as Response);
    try {
      const transport = makeRemoteTransport();
      const socket = MockWebSocket.instances[MockWebSocket.instances.length - 1];
      socket.open();
      const seen: unknown[] = [];
      transport.onOperationFinished((event) => seen.push(event));

      for (const payload of [finished, failed, ...malformed]) {
        socket.message({ type: "operation:finished", payload });
      }

      expect(seen).toEqual([finished, failed]);

      const stopped: unknown[] = [];
      const stop = transport.onOperationFinished((event) => stopped.push(event));
      stop();
      socket.message({ type: "operation:finished", payload: finished });
      expect(stopped).toEqual([]);
    } finally {
      globalThis.WebSocket = originalWebSocket;
      globalThis.fetch = originalFetch;
    }
  });

  it("electron transport subscribes through the preload bridge with the same validation", () => {
    const bridge: { handler: ((payload: unknown) => void) | null; removed: number } = { handler: null, removed: 0 };
    (window as unknown as Record<string, unknown>).strideterm = {
      onOperationFinished: (handler: (payload: unknown) => void) => {
        bridge.handler = handler;
        return () => {
          bridge.removed += 1;
        };
      },
    };
    try {
      const transport = createTransport();
      const seen: unknown[] = [];
      transport.onOperationFinished((event) => seen.push(event));

      for (const payload of [finished, failed, ...malformed]) bridge.handler?.(payload);

      expect(seen).toEqual([finished, failed]);
      const stop = transport.onOperationFinished(() => {});
      stop();
      expect(bridge.removed).toBe(1);
    } finally {
      delete (window as unknown as Record<string, unknown>).strideterm;
    }
  });
});

describe("attachment upload and read on both transports", () => {
  const transferId = "6f1c7d0e-6b52-4f3c-9d44-1f2a3b4c5d6e";
  const record = {
    transferId,
    path: `.strideterm/attachments/${transferId}/a.png`,
    size: 4,
    sha256: "a".repeat(64),
    name: "a.png",
    uploadedAt: 5,
  };
  const calls = [
    {
      method: "attachmentUploadBegin",
      channel: "attachment:upload:begin",
      route: "/api/attachment/upload/begin",
      schema: attachmentUploadBeginSchema,
      payload: { workspaceId: "ws", name: "a.png", size: 4, idempotencyKey: "k" },
      reply: { transferId, chunkBytes: 512 * 1024, received: 0 },
    },
    {
      method: "attachmentUploadChunk",
      channel: "attachment:upload:chunk",
      route: "/api/attachment/upload/chunk",
      schema: attachmentUploadChunkSchema,
      payload: { workspaceId: "ws", transferId, offset: 0, data: "AAAA" },
      reply: { received: 3 },
    },
    {
      method: "attachmentUploadFinish",
      channel: "attachment:upload:finish",
      route: "/api/attachment/upload/finish",
      schema: attachmentTransferSchema,
      payload: { workspaceId: "ws", transferId },
      reply: record,
    },
    {
      method: "attachmentUploadCancel",
      channel: "attachment:upload:cancel",
      route: "/api/attachment/upload/cancel",
      schema: attachmentTransferSchema,
      payload: { workspaceId: "ws", transferId },
      reply: { ok: true },
    },
    {
      method: "attachmentRead",
      channel: "attachment:read",
      route: "/api/attachment/read",
      schema: attachmentReadSchema,
      payload: { workspaceId: "ws", transferId, name: "a.png", offset: 0, length: 4 },
      reply: { data: "AAAAAA==", size: 4, eof: true },
    },
  ] as const;

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).strideterm;
  });

  it("the Electron transport sends each payload to its channel and validates the answer", async () => {
    const invoked: Array<{ channel: string; payload: unknown }> = [];
    const stub: Record<string, unknown> = {};
    for (const call of calls)
      stub[call.method] = async (payload: unknown) => {
        invoked.push({ channel: call.channel, payload });
        return call.reply;
      };
    (window as unknown as Record<string, unknown>).strideterm = stub;
    const transport = createTransport() as unknown as Record<string, (payload: unknown) => Promise<unknown>>;
    for (const call of calls) {
      expect(call.schema.safeParse(call.payload).success, call.method).toBe(true);
      await expect(transport[call.method](reactive({ ...call.payload })), call.method).resolves.toEqual(call.reply);
    }
    expect(invoked.map((entry) => entry.payload)).toEqual(calls.map((call) => call.payload));
    stub.attachmentUploadBegin = async () => ({ nope: true });
    await expect(transport.attachmentUploadBegin(calls[0].payload)).rejects.toThrow(
      "Invalid attachment upload response",
    );
    stub.attachmentRead = async () => ({ data: 1 });
    await expect(transport.attachmentRead(calls[4].payload)).rejects.toThrow("Invalid attachment read response");
  });

  it("the remote transport posts each payload to its route and validates the answer", async () => {
    const sent: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const call = calls.find((entry) => String(url) === entry.route)!;
      sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return { ok: true, json: async () => call.reply } as Response;
    }) as unknown as typeof fetch;
    const transport = makeRemoteTransport() as unknown as Record<string, (payload: unknown) => Promise<unknown>>;
    for (const call of calls) {
      expect(typeof transport[call.method], call.method).toBe("function");
      await expect(transport[call.method](call.payload), call.method).resolves.toEqual(call.reply);
    }
    expect(sent).toEqual(calls.map((call) => ({ url: call.route, body: call.payload })));
    for (const entry of sent) {
      const call = calls.find((candidate) => candidate.route === entry.url)!;
      expect(call.schema.safeParse(entry.body).success, call.route).toBe(true);
    }
    globalThis.fetch = vi.fn(
      async () => ({ ok: true, json: async () => ({ received: "x" }) }) as Response,
    ) as unknown as typeof fetch;
    await expect(transport.attachmentUploadChunk(calls[1].payload)).rejects.toThrow(
      "Invalid attachment upload response",
    );
  });
});
