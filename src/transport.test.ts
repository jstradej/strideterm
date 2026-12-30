/**
 * Verifies that the remote transport routes profile/workspace/session
 * activations to the correct /api/remote-client/* endpoints.
 */
import { describe, it, expect, vi } from "vitest";
import {
  registerTransportHooks,
  registerTransportSuiteHooks,
  makeRemoteTransport,
  capturedUrls,
  capturedBodies,
  MockWebSocket,
} from "../test/helpers/transport-harness.js";

registerTransportHooks();

describe("remote transport endpoint routing", () => {
  registerTransportSuiteHooks();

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
      dashboardBack: true,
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

  it("reports Dashboard state only after the native host enables Back for this document", () => {
    const postMessage = vi.fn();
    const challenge = "a".repeat(22);
    window.StridetermHost = { postMessage };
    const transport = makeRemoteTransport();
    const bridge = (
      window as unknown as {
        __stridetermRemote: {
          enableDashboardBack(_value: unknown): boolean;
          dismissDashboard(_value: unknown): boolean;
        };
      }
    ).__stridetermRemote;
    const dismiss = vi.fn(() => transport.reportDashboardOpen!(false));
    transport.reportDashboardOpen!(true);
    transport.setDashboardBackHandler!(dismiss);
    postMessage.mockClear();
    expect(bridge.dismissDashboard(challenge)).toBe(false);
    expect(bridge.enableDashboardBack("invalid")).toBe(false);
    expect(postMessage).not.toHaveBeenCalled();

    expect(bridge.enableDashboardBack(challenge)).toBe(true);
    expect(bridge.dismissDashboard("b".repeat(22))).toBe(false);
    expect(bridge.dismissDashboard(challenge)).toBe(true);
    expect(bridge.dismissDashboard(challenge)).toBe(false);
    expect(dismiss).toHaveBeenCalledOnce();
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toEqual([
      { type: "dashboard-back-state", challenge, open: true },
      { type: "dashboard-back-state", challenge, open: false },
    ]);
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
        appState: {
          workspaces: [
            {
              id: "ws1",
              name: "Project",
              panels: [{ id: "panel-a", title: "Codex", command: "codex --model internal-test" }],
            },
          ],
        },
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
        attention: {
          sessions: { "ws1:panel-b": { topicAgent: "claude", tabTitle: { primary: "Shell", suffix: "Fix login" } } },
        },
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
      sessionInfo: { kind: "agent", provider: "codex" },
    });
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      type: "selection-changed",
      profileId: "p1",
      workspaceId: "ws1",
      workspaceName: "Project renamed",
      panelId: "panel-b",
      panelName: "Shell (Fix login)",
      sessionInfo: { kind: "agent", provider: "claude" },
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
      sessionInfo: { kind: "terminal" },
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
});
