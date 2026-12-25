import type { createGitHubApi } from "./github-api.js";
import { describe, expect, test, vi } from "vitest";
import { createManager, defaultPr, jsonOk, connection } from "../../test/helpers/github-manager-harness.js";

describe("GitHubManager createPullRequestForWorkspace audit", () => {
  test.each(["user", "team"])("recovers a lost %s review request and skips a pending request", async (kind) => {
    const auditEntries: Record<string, unknown>[] = [];
    const { manager, fetchImpl } = createManager({ auditLogStore: { logEntry: (entry) => auditEntries.push(entry) } });
    const team = kind === "team";
    const reviewer = { id: 77, login: team ? "acme/platform" : "bob" };
    const pending = (exists: boolean) =>
      team
        ? { users: [{ id: 77, login: "platform" }], teams: exists ? [{ id: 77, slug: "platform" }] : [] }
        : { users: exists ? [reviewer] : [], teams: [] };
    const head = { sha: "a".repeat(40), ref: "feature", repo: { full_name: "fork/web" } };
    const base = { sha: "b".repeat(40), ref: "main", repo: { full_name: "acme/web" } };
    const pr = defaultPr("acme", "web", 44, { id: 120, head, base });
    fetchImpl.mockResolvedValueOnce(jsonOk(pr));
    if (team) {
      await expect(
        manager.inspectWorkspaceReviewRequest(connection, "token", "acme", "web", 44, "outside/platform"),
      ).rejects.toThrow("organization that owns this repository");
      expect(fetchImpl).not.toHaveBeenCalled();
      fetchImpl
        .mockResolvedValueOnce(jsonOk({ id: 77, slug: "platform", organization: { id: 55, login: "acme" } }))
        .mockResolvedValueOnce(jsonOk({ full_name: "acme/web", permissions: { push: true } }));
    } else {
      fetchImpl.mockResolvedValueOnce(jsonOk({ permission: "write", user: reviewer }));
    }
    fetchImpl
      .mockResolvedValueOnce(jsonOk(pending(false)))
      .mockResolvedValueOnce(jsonOk(pr))
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValueOnce(jsonOk(pending(true)))
      .mockResolvedValueOnce(
        jsonOk({
          ...pr,
          base: { ...base, repo: { ...base.repo, full_name: "Acme/Web" } },
        }),
      )
      .mockResolvedValueOnce(jsonOk(pending(true)))
      .mockResolvedValueOnce(jsonOk(pr))
      .mockResolvedValueOnce(jsonOk(pending(false)))
      .mockResolvedValueOnce(jsonOk({ ...pr, head: { ...head, sha: "c".repeat(40) } }));
    const target = await manager.inspectWorkspaceReviewRequest(connection, "token", "acme", "web", 44, reviewer.login);
    const request = () =>
      manager.requestWorkspacePullRequestReview(connection, "token", "acme", "web", 44, target, () => {});
    await expect(request()).resolves.toBeUndefined();
    await expect(request()).resolves.toBeUndefined();
    await expect(request()).rejects.toThrow("The pull request changed");
    const posts = fetchImpl.mock.calls.filter(([, options]) => (options as RequestInit).method === "POST");
    expect(posts).toEqual([
      [
        "https://api.github.com/repos/acme/web/pulls/44/requested_reviewers",
        expect.objectContaining({
          body: JSON.stringify(team ? { team_reviewers: ["platform"] } : { reviewers: ["bob"] }),
        }),
      ],
    ]);
    const write = auditEntries.findIndex((entry) => entry.method === "POST");
    const auditOperation = (entry: Record<string, unknown> | undefined) =>
      (JSON.parse(String(entry?.details || "{}")) as { operationId?: string }).operationId;
    expect(auditOperation(auditEntries[write])).toBeTruthy();
    expect(auditOperation(auditEntries[write + 1])).toBe(auditOperation(auditEntries[write]));
    expect(auditOperation(auditEntries[write + 2])).toBe(auditOperation(auditEntries[write]));
    expect(auditOperation(auditEntries[write + 3])).not.toBe(auditOperation(auditEntries[write]));
  });

  test("does not request review from the PR author if the author identity changes after preview", async () => {
    const { manager, fetchImpl } = createManager();
    const reviewer = { id: 77, login: "reviewer" };
    const head = { sha: "a".repeat(40), ref: "feature", repo: { full_name: "fork/web" } };
    const base = { sha: "b".repeat(40), ref: "main", repo: { full_name: "acme/web" } };
    const pr = defaultPr("acme", "web", 44, { id: 120, head, base });
    fetchImpl
      .mockResolvedValueOnce(jsonOk(pr))
      .mockResolvedValueOnce(jsonOk({ permission: "write", user: reviewer }))
      .mockResolvedValueOnce(jsonOk({ users: [], teams: [] }))
      .mockResolvedValueOnce(jsonOk({ ...pr, user: { id: 77, login: "different-login" } }));
    const target = await manager.inspectWorkspaceReviewRequest(connection, "token", "acme", "web", 44, reviewer.login);

    await expect(
      manager.requestWorkspacePullRequestReview(connection, "token", "acme", "web", 44, target, () => {}),
    ).rejects.toThrow("Choose a reviewer other than the pull request author.");
    expect(fetchImpl.mock.calls.every(([, options]) => (options as RequestInit).method === "GET")).toBe(true);
  });

  test("does not submit a workspace review request when a pending reviewer lacks identity", async () => {
    const { manager, fetchImpl } = createManager();
    const reviewer = { id: 77, login: "bob" };
    fetchImpl.mockResolvedValueOnce(jsonOk({ users: [{ login: "other-reviewer" }], teams: [] }));
    await expect(
      manager.requestWorkspacePullRequestReview(
        connection,
        "token",
        "acme",
        "web",
        44,
        { id: 120, reviewer, revision: [] },
        () => {},
      ),
    ).rejects.toThrow("GitHub did not return the complete reviewer requests");
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      "https://api.github.com/repos/acme/web/pulls/44/requested_reviewers",
      expect.objectContaining({ method: "GET" }),
    );
  });

  test.each(["REST ID", "node ID", "target repository ID", "head revision", "base revision", "closed state"] as const)(
    "does not confirm a workspace review request when the PR identity changes after the POST (%o)",
    async (changedField) => {
      const { manager, fetchImpl } = createManager();
      const reviewer = { id: 77, login: "bob" };
      const pr = defaultPr("acme", "web", 44, {
        id: 120,
        node_id: "original",
        head: { sha: "a".repeat(40), ref: "feature", repo: { full_name: "fork/web" } },
        base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "acme/web", id: 501 } },
      });
      const change =
        changedField === "REST ID"
          ? { id: 121 }
          : changedField === "node ID"
            ? { node_id: "replacement" }
            : changedField === "target repository ID"
              ? { base: { ...pr.base, repo: { ...pr.base.repo, id: 502 } } }
              : changedField === "head revision"
                ? { head: { ...pr.head, sha: "c".repeat(40) } }
                : changedField === "base revision"
                  ? { base: { ...pr.base, sha: "d".repeat(40) } }
                  : { state: "closed" };
      const replaced = { ...pr, ...change, requested_reviewers: [reviewer] };
      fetchImpl
        .mockResolvedValueOnce(
          jsonOk({
            ...pr,
            node_id: undefined,
            base: { ...pr.base, repo: { full_name: "acme/web" } },
          }),
        )
        .mockResolvedValueOnce(jsonOk({ permission: "write", user: reviewer }))
        .mockResolvedValueOnce(jsonOk({ users: [], teams: [] }))
        .mockResolvedValueOnce(jsonOk(pr))
        .mockResolvedValueOnce(jsonOk(replaced))
        .mockResolvedValueOnce(jsonOk({ users: [reviewer], teams: [] }))
        .mockResolvedValueOnce(jsonOk(replaced));
      const target = await manager.inspectWorkspaceReviewRequest(
        connection,
        "token",
        "acme",
        "web",
        44,
        reviewer.login,
      );
      await expect(
        manager.requestWorkspacePullRequestReview(connection, "token", "acme", "web", 44, target, () => {}),
      ).rejects.toThrow("The pull request changed");
      const writes = fetchImpl.mock.calls.filter(([, options]) => (options as RequestInit).method === "POST");
      expect(writes).toHaveLength(1);
    },
  );

  test.each([true, false])("verifies GitHub actually added the assignee (%s)", async (applied) => {
    const auditEntries: Record<string, unknown>[] = [];
    const { manager, fetchImpl } = createManager({ auditLogStore: { logEntry: (entry) => auditEntries.push(entry) } });
    fetchImpl
      .mockResolvedValueOnce(jsonOk(defaultPr("acme", "web", 44, { id: 120, assignees: [{ login: "Existing" }] })))
      .mockResolvedValueOnce(jsonOk({ number: 44, assignees: [{ login: "existing" }] }))
      .mockResolvedValueOnce(
        jsonOk(
          defaultPr("acme", "web", 44, {
            id: 120,
            assignees: [{ login: "Existing" }, ...(applied ? [{ login: "Alice" }] : [])],
          }),
        ),
      );
    const assignment = manager.addPullRequestAssignees(
      connection,
      "token",
      "acme",
      "web",
      44,
      { id: 120, entries: ["Existing"] },
      ["existing", "alice"],
      () => {},
    );
    if (applied) await expect(assignment).resolves.toBeUndefined();
    else await expect(assignment).rejects.toThrow("GitHub did not confirm the change to assignees");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      "https://api.github.com/repos/acme/web/issues/44/assignees",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ assignees: ["alice"] }),
      }),
    );
    expect(fetchImpl).toHaveBeenNthCalledWith(
      3,
      "https://api.github.com/repos/acme/web/pulls/44",
      expect.objectContaining({ method: "GET" }),
    );
    expect(auditEntries.map((entry) => entry.method)).toEqual(["GET", "POST", "GET"]);
    const operationIds = auditEntries.map(
      (entry) => (JSON.parse(String(entry.details)) as { operationId: string }).operationId,
    );
    expect(operationIds[0]).toBeTruthy();
    expect(operationIds).toEqual(Array(3).fill(operationIds[0]));
  });

  test("adds only missing PR labels and reconciles a lost response by reading that PR", async () => {
    const { manager, fetchImpl } = createManager();
    fetchImpl
      .mockResolvedValueOnce(jsonOk(defaultPr("acme", "web", 44, { id: 120, labels: [{ name: "Existing" }] })))
      .mockRejectedValueOnce(new Error("lost label response"))
      .mockResolvedValueOnce(
        jsonOk(
          defaultPr("acme", "web", 44, {
            id: 120,
            labels: [{ name: "Existing" }, { name: "Bug" }],
          }),
        ),
      );
    await expect(
      manager.addPullRequestLabels(
        connection,
        "token",
        "acme",
        "web",
        44,
        { id: 120, labels: ["Existing"] },
        ["existing", "Bug"],
        () => {},
      ),
    ).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      "https://api.github.com/repos/acme/web/issues/44/labels",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ labels: ["Bug"] }),
      }),
    );
    expect(fetchImpl).toHaveBeenNthCalledWith(
      3,
      "https://api.github.com/repos/acme/web/pulls/44",
      expect.objectContaining({ method: "GET" }),
    );
    fetchImpl.mockClear();
    fetchImpl.mockResolvedValueOnce(jsonOk(defaultPr("acme", "web", 44, { id: 120, labels: [{ name: "Bug" }] })));
    await manager.addPullRequestLabels(
      connection,
      "token",
      "acme",
      "web",
      44,
      { id: 120, labels: [] },
      ["bug"],
      () => {},
    );
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      "https://api.github.com/repos/acme/web/pulls/44",
      expect.objectContaining({ method: "GET" }),
    );
  });

  test("guards a workspace label write through reconciliation across connections", async () => {
    const { manager, fetchImpl } = createManager();
    const pr = defaultPr("acme", "web", 44, { id: 120, labels: [{ name: "Bug" }] });
    let finishRead!: (response: ReturnType<typeof jsonOk>) => void;
    const pendingRead = new Promise<ReturnType<typeof jsonOk>>((resolve) => {
      finishRead = resolve;
    });
    fetchImpl
      .mockResolvedValueOnce(jsonOk({ ...pr, labels: [] }))
      .mockResolvedValueOnce(jsonOk([{ name: "Bug" }]))
      .mockReturnValueOnce(pendingRead);
    const addLabels = (selected: typeof connection, repo = "web") =>
      manager.addPullRequestLabels(selected, "token", "acme", repo, 44, { id: 120, labels: [] }, ["Bug"], () => {});
    const first = addLabels(connection);
    try {
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
      await expect(addLabels({ ...connection, id: "gh-other" })).rejects.toThrow("already being updated");
      await expect(addLabels({ ...connection, id: "gh-other" }, "renamed")).rejects.toThrow("already being updated");
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally {
      finishRead(jsonOk(pr));
      await first;
    }
    fetchImpl.mockResolvedValueOnce(jsonOk(pr));
    await expect(addLabels(connection)).resolves.toBeUndefined();
  });

  test("does not confirm a label write from a readback that finishes after its deadline", async () => {
    const { manager } = createManager();
    const api = manager.api as ReturnType<typeof createGitHubApi>;
    const write = vi.spyOn(api, "addPullRequestEntries").mockResolvedValue([{ name: "Bug" }]);
    const deadline = new AbortController();
    const read = vi
      .spyOn(api, "getPullRequest")
      .mockResolvedValueOnce(defaultPr("acme", "web", 44, { id: 120, labels: [] }))
      .mockImplementation(async () => {
        deadline.abort(new Error("Readback expired"));
        return defaultPr("acme", "web", 44, { id: 120, labels: [{ name: "Bug" }] });
      });
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementationOnce(() => new AbortController().signal)
      .mockImplementationOnce(() => new AbortController().signal)
      .mockReturnValueOnce(deadline.signal);
    try {
      await expect(
        manager.addPullRequestLabels(
          connection,
          "token",
          "acme",
          "web",
          44,
          { id: 120, labels: [] },
          ["Bug"],
          () => {},
        ),
      ).rejects.toThrow("GitHub did not confirm the change to labels");
      expect(write).toHaveBeenCalledOnce();
      expect(read).toHaveBeenNthCalledWith(2, connection, "token", "acme", "web", 44, deadline.signal);
      expect(timeout).toHaveBeenCalledWith(6000);
    } finally {
      timeout.mockRestore();
    }
  });

  test.each([{ id: 121 }, { node_id: "replacement" }, { base: { repo: { id: 502, full_name: "acme/web" } } }])(
    "requires the same PR identity even when the label write returns the requested labels (%o)",
    async (change) => {
      const { manager, fetchImpl } = createManager();
      fetchImpl
        .mockResolvedValueOnce(
          jsonOk(
            defaultPr("acme", "web", 44, {
              id: 120,
              node_id: "original",
              base: { repo: { id: 501, full_name: "acme/web" } },
              labels: [],
            }),
          ),
        )
        .mockResolvedValueOnce(jsonOk([{ name: "Bug" }]))
        .mockResolvedValueOnce(
          jsonOk(
            defaultPr("acme", "web", 44, {
              id: 120,
              node_id: "original",
              base: { repo: { id: 501, full_name: "acme/web" } },
              labels: [{ name: "Bug" }],
              ...change,
            }),
          ),
        );
      await expect(
        manager.addPullRequestLabels(
          connection,
          "token",
          "acme",
          "web",
          44,
          { id: 120, labels: [] },
          ["Bug"],
          () => {},
        ),
      ).rejects.toThrow("GitHub did not confirm the change to labels");
      expect(fetchImpl).toHaveBeenCalledTimes(3);

      fetchImpl.mockClear();
      fetchImpl.mockResolvedValueOnce(
        jsonOk(
          defaultPr("acme", "web", 44, {
            id: 120,
            node_id: "original",
            base: { repo: { id: 501, full_name: "acme/web" } },
            labels: [],
            ...change,
          }),
        ),
      );
      await expect(
        manager.addPullRequestLabels(
          connection,
          "token",
          "acme",
          "web",
          44,
          {
            id: 120,
            nodeId: "original",
            repositoryId: "501",
            labels: ["Bug"],
          },
          ["Bug"],
          () => {},
        ),
      ).rejects.toThrow("The pull request changed");
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
        "https://api.github.com/repos/acme/web/pulls/44",
        expect.objectContaining({ method: "GET" }),
      );
    },
  );

  test.each(["labels", "assignees"])("rejects late PR %s after connection invalidation", async (field) => {
    const { manager } = createManager();
    manager.api.getPullRequest = vi.fn(async () => {
      manager.invalidateConnection(connection.id, "default");
      return defaultPr("acme", "web", 44, { id: 120, [field]: [] });
    });
    const read =
      field === "labels"
        ? manager.inspectPullRequestLabels(connection, "token", "acme", "web", 44)
        : manager.inspectPullRequestAssignees(connection, "token", "acme", "web", 44);
    await expect(read).rejects.toThrow("The GitHub connection changed while verifying pull request metadata.");
  });

  test.each([{ merged_at: "2026-03-17T10:00:00Z" }, { labels: [{ id: 8 }] }])(
    "does not apply labels when GitHub cannot verify the open PR and its labels (%o)",
    async (change) => {
      const { manager, fetchImpl } = createManager();
      fetchImpl.mockResolvedValueOnce(
        jsonOk(
          defaultPr("acme", "web", 44, {
            id: 120,
            state: "open",
            labels: [],
            ...change,
          }),
        ),
      );

      await expect(
        manager.addPullRequestLabels(
          connection,
          "token",
          "acme",
          "web",
          44,
          { id: 120, labels: [] },
          ["Bug"],
          () => {},
        ),
      ).rejects.toThrow("GitHub did not verify the open pull request");
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
        "https://api.github.com/repos/acme/web/pulls/44",
        expect.objectContaining({ method: "GET" }),
      );
    },
  );

  test.each([true, false])("verifies the GitHub fork network before submission (related = %s)", async (related) => {
    const { manager, fetchImpl } = createManager();
    const source = { owner: "acme", repo: "web-fork" };
    const target = { owner: "acme", repo: "web" };
    fetchImpl
      .mockResolvedValueOnce(
        jsonOk({
          id: 76,
          full_name: "Acme/Web-Fork",
          fork: true,
          source: { id: related ? 5 : 6 },
          permissions: { push: true },
        }),
      )
      .mockResolvedValueOnce(jsonOk({ id: 5, full_name: "acme/web", fork: false }));
    const result = manager.verifyPullRequestFork(connection, "test-token", source, target);
    if (related) await expect(result).resolves.toEqual({ id: "76", canPush: true, targetRepositoryId: "5" });
    else await expect(result).rejects.toThrow("not in the same GitHub fork network");
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      "https://api.github.com/repos/acme/web-fork",
      "https://api.github.com/repos/acme/web",
    ]);
  });

  test("discards fork repository verification after connection invalidation", async () => {
    const { manager } = createManager();
    manager.api.getRepositoryForFork = vi
      .fn()
      .mockResolvedValueOnce({ id: 76, full_name: "acme/web-fork", fork: true, source: { id: 5 } })
      .mockImplementationOnce(async () => {
        manager.invalidateConnection(connection.id, "default");
        return { id: 5, full_name: "acme/web", fork: false };
      });

    await expect(
      manager.verifyPullRequestFork(
        connection,
        "test-token",
        { owner: "acme", repo: "web-fork" },
        { owner: "acme", repo: "web" },
      ),
    ).rejects.toThrow("The GitHub connection changed while verifying the selected repositories");
  });

  test.each(["acme", "contributor"])(
    "namespaces the %s fork head and verifies the returned source repository",
    async (headOwner) => {
      const auditEntries: Record<string, unknown>[] = [];
      const { manager, fetchImpl } = createManager({
        auditLogStore: { logEntry: (entry) => auditEntries.push(entry) },
      });
      manager.setSnapshot({
        connections: [{ ...connection, profileId: "default", tokenRef: "cred:gh-main" }],
        pullRequests: {},
        inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
      } as never);
      const receipt = {
        number: 44,
        id: 744,
        html_url: "https://github.com/acme/web/pull/44",
        title: "Fork PR",
        state: "open",
        draft: false,
        head: { ref: "remote-feature", repo: { id: 76, full_name: `${headOwner}/web-fork` } },
        base: { ref: "main", repo: { id: 5, full_name: "acme/web" } },
      };
      fetchImpl.mockResolvedValueOnce(jsonOk(receipt));
      const request = {
        connectionId: "gh-main",
        owner: "acme",
        repo: "web",
        sourceRepository: { owner: headOwner, repo: "web-fork", id: "76" },
        sourceBranch: "remote-feature",
        targetBranch: "main",
        targetRepositoryId: "5",
        title: "Fork PR",
        description: "",
        workspaceProfileId: "default",
      };
      await expect(manager.createPullRequestForWorkspace(request)).resolves.toMatchObject({ pullRequestNumber: 44 });
      expect(fetchImpl).toHaveBeenNthCalledWith(
        1,
        "https://api.github.com/repos/acme/web/pulls",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            title: "Fork PR",
            head: `${headOwner}:remote-feature`,
            head_repo: "web-fork",
            base: "main",
            draft: false,
          }),
        }),
      );

      fetchImpl
        .mockRejectedValueOnce(new Error("response lost"))
        .mockResolvedValueOnce(jsonOk([receipt]))
        .mockResolvedValueOnce(jsonOk(receipt));
      await expect(manager.createPullRequestForWorkspace(request)).rejects.toThrow("Open PR #44 already matches");
      expect(fetchImpl).toHaveBeenNthCalledWith(
        3,
        `https://api.github.com/repos/acme/web/pulls?state=open&head=${headOwner}%3Aremote-feature&base=main&per_page=2`,
        expect.objectContaining({ method: "GET" }),
      );
      const mismatched = { ...receipt, head: { ...receipt.head, repo: { ...receipt.head.repo, id: 77 } } };
      fetchImpl.mockResolvedValueOnce(jsonOk(mismatched)).mockResolvedValueOnce(jsonOk([mismatched]));
      await expect(manager.createPullRequestForWorkspace(request)).rejects.toThrow(
        "GitHub did not confirm whether it created the pull request",
      );
      const wrongTarget = { ...receipt, base: { ...receipt.base, repo: { ...receipt.base.repo, id: 6 } } };
      fetchImpl.mockResolvedValueOnce(jsonOk(wrongTarget)).mockResolvedValueOnce(jsonOk([wrongTarget]));
      await expect(manager.createPullRequestForWorkspace(request)).rejects.toThrow(
        "GitHub did not confirm whether it created the pull request",
      );
      const inconsistent = { ...receipt, merged_at: "2026-03-17T10:00:00Z" };
      fetchImpl.mockResolvedValueOnce(jsonOk(inconsistent)).mockResolvedValueOnce(jsonOk([inconsistent]));
      await expect(manager.createPullRequestForWorkspace(request)).rejects.toThrow(
        "GitHub did not confirm whether it created the pull request",
      );
      const attempts = auditEntries.map((entry) => ({
        method: entry.method,
        operationId: (JSON.parse(String(entry.details)) as { operationId: string }).operationId,
      }));
      expect(attempts.map(({ method }) => method)).toEqual([
        "POST",
        "POST",
        "GET",
        "GET",
        "POST",
        "GET",
        "POST",
        "GET",
        "POST",
        "GET",
      ]);
      expect(attempts[0]?.operationId).toBeTruthy();
      expect(attempts[1]?.operationId).toBeTruthy();
      expect(attempts[1]?.operationId).not.toBe(attempts[0]?.operationId);
      expect(attempts[2]?.operationId).toBe(attempts[1]?.operationId);
      expect(attempts[3]?.operationId).toBe(attempts[1]?.operationId);
    },
  );

  test("records one successful user-initiated PR creation", async () => {
    const entries: Record<string, unknown>[] = [];
    const { manager } = createManager({ auditLogStore: { logEntry: (entry) => entries.push(entry) } });
    manager.setSnapshot({
      connections: [{ ...connection, profileId: "default", tokenRef: "cred:gh-main" }],
      pullRequests: {},
      inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
    } as never);

    await expect(
      manager.createPullRequestForWorkspace({
        connectionId: "gh-main",
        owner: "acme",
        repo: "web",
        sourceBranch: "feature/audit",
        targetBranch: "main",
        title: "Create PR",
        description: "Audited creation",
        workspaceProfileId: "default",
      }),
    ).resolves.toEqual({
      pullRequestNumber: 43,
      url: "https://github.com/acme/web/pull/43",
      title: "Create PR",
      restId: 743,
    });

    expect(entries.filter((entry) => entry.category === "write")).toMatchObject([
      { operation: "createPullRequest", connectionId: "gh-main", success: true, userInitiated: true },
    ]);
  });

  test("accepts a draft creation receipt on the configured GitHub Enterprise host", async () => {
    const { manager, fetchImpl } = createManager();
    const hostUrl = "https://ghe.example";
    const apiBaseUrl = `${hostUrl}/api/v3`;
    const url = `${hostUrl}/acme/web/pull/43`;
    manager.setSnapshot({
      connections: [{ ...connection, hostUrl, apiBaseUrl, profileId: "default", tokenRef: "cred:gh-main" }],
      pullRequests: {},
      inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
    } as never);
    fetchImpl.mockResolvedValueOnce(
      jsonOk({
        number: 43,
        node_id: "created-pr-node",
        html_url: url,
        title: "Draft PR",
        state: "open",
        draft: true,
        head: { ref: "feature/audit", repo: { full_name: "Acme/Web" } },
        base: { ref: "main", repo: { full_name: "Acme/Web" } },
      }),
    );

    await expect(
      manager.createPullRequestForWorkspace({
        connectionId: "gh-main",
        owner: "acme",
        repo: "web",
        sourceBranch: "feature/audit",
        targetBranch: "main",
        title: "Draft PR",
        description: "",
        isDraft: true,
        workspaceProfileId: "default",
      }),
    ).resolves.toEqual({
      pullRequestNumber: 43,
      url,
      title: "Draft PR",
      nodeId: "created-pr-node",
    });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      `${apiBaseUrl}/repos/acme/web/pulls`,
      expect.objectContaining({ method: "POST", body: expect.stringContaining('"draft":true') }),
    );
  });

  test.each(["create", "recovery"])(
    "invalidates the active GitHub connection after a 401 during PR %s",
    async (step) => {
      const { manager, fetchImpl } = createManager();
      manager.setSnapshot({ ...manager.getSnapshot(), connections: [connection] });
      if (step === "recovery") fetchImpl.mockRejectedValueOnce(new Error("Response lost"));
      fetchImpl.mockResolvedValueOnce({ ...jsonOk({ message: "Bad credentials" }), ok: false, status: 401 });
      await expect(
        manager.createPullRequestForWorkspace({
          connectionId: connection.id,
          owner: "acme",
          repo: "web",
          sourceBranch: "feature/audit",
          targetBranch: "main",
          title: "Create PR",
          description: "",
        }),
      ).rejects.toThrow(step === "create" ? "(401)" : "GitHub did not confirm");
      expect(manager.getSnapshot().connections[0]).toMatchObject({ accessDenied: true });
      expect(
        fetchImpl.mock.calls.filter(([, options]) => (options as RequestInit | undefined)?.method === "POST"),
      ).toHaveLength(1);
    },
  );

  test.each([
    "lost response",
    "wrong repository",
    "wrong pull number",
    "wrong head branch",
    "wrong base branch",
    "wrong head repository",
    "wrong draft state",
    "missing identity",
    "matching PR",
    "matching PR with a next page",
    "matching branches in a draft",
    "fork PR",
    "ambiguous",
    "removed connection",
  ])("reports unconfirmed creation without repeating the POST (%s)", async (scenario) => {
    const { manager, fetchImpl } = createManager();
    manager.setSnapshot({
      connections: [{ ...connection, profileId: "default", tokenRef: "cred:gh-main" }],
      pullRequests: {},
      inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
    } as never);
    fetchImpl.mockImplementationOnce(async () => {
      if (scenario !== "missing identity" && !scenario.startsWith("wrong")) throw new Error("socket disconnected");
      const html_url =
        scenario === "wrong repository"
          ? "https://github.com/acme/other/pull/43"
          : scenario === "wrong pull number"
            ? "https://github.com/acme/web/pull/44"
            : "https://github.com/acme/web/pull/43";
      return jsonOk({
        number: 43,
        ...(scenario !== "missing identity" && { id: 743 }),
        title: "Create PR",
        html_url,
        state: "open",
        draft: scenario === "wrong draft state",
        head: {
          ref: scenario === "wrong head branch" ? "feature/other" : "feature/audit",
          repo: { full_name: scenario === "wrong head repository" ? "fork/web" : "acme/web" },
        },
        base: { ref: scenario === "wrong base branch" ? "release" : "main", repo: { full_name: "acme/web" } },
      });
    });
    const match = {
      number: 44,
      id: 744,
      title: "Existing PR",
      html_url: "https://github.com/acme/web/pull/44",
      state: "open",
      draft: scenario === "matching branches in a draft",
      head: { ref: "feature/audit", repo: { full_name: scenario === "fork PR" ? "fork/web" : "acme/web" } },
      base: { ref: "main", repo: { full_name: "acme/web" } },
    };
    fetchImpl.mockImplementationOnce(async () => {
      if (scenario === "removed connection") {
        manager.setSnapshot({
          connections: [],
          pullRequests: {},
          inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
        } as never);
      }
      if (scenario === "matching PR with a next page") {
        return jsonOk([match], { link: '<https://api.github.com/repos/acme/web/pulls?page=2>; rel="next"' });
      }
      return jsonOk(
        scenario === "ambiguous"
          ? [match, { ...match, number: 45 }]
          : ["matching PR", "matching branches in a draft", "fork PR", "removed connection"].includes(scenario)
            ? [match]
            : [],
      );
    });
    if (scenario === "matching PR") fetchImpl.mockResolvedValueOnce(jsonOk(match));
    await expect(
      manager.createPullRequestForWorkspace({
        connectionId: "gh-main",
        owner: "acme",
        repo: "web",
        sourceBranch: "feature/audit",
        targetBranch: "main",
        title: "Create PR",
        description: "",
        workspaceProfileId: "default",
      }),
    ).rejects.toThrow(
      scenario === "matching PR"
        ? "Open PR #44 already matches these branches."
        : "GitHub did not confirm whether it created the pull request.",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(scenario === "matching PR" ? 3 : 2);
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      "https://api.github.com/repos/acme/web/pulls",
      expect.objectContaining({ method: "POST", signal: expect.any(AbortSignal) }),
    );
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      "https://api.github.com/repos/acme/web/pulls?state=open&head=acme%3Afeature%2Faudit&base=main&per_page=2",
      expect.objectContaining({ method: "GET" }),
    );
  });

  test("does not recover a different PR from a partial creation response with known IDs", async () => {
    const { manager, fetchImpl } = createManager();
    manager.setSnapshot({ ...manager.getSnapshot(), connections: [connection] });
    const recovered = defaultPr("acme", "web", 44, {
      id: 744,
      node_id: "different",
      head: { ref: "feature/audit", repo: { full_name: "acme/web" } },
    });
    fetchImpl
      .mockResolvedValueOnce(jsonOk({ number: 44, id: 743, node_id: "original" }))
      .mockResolvedValueOnce(jsonOk([recovered]))
      .mockResolvedValueOnce(jsonOk(recovered));

    await expect(
      manager.createPullRequestForWorkspace({
        connectionId: connection.id,
        owner: "acme",
        repo: "web",
        sourceBranch: "feature/audit",
        targetBranch: "main",
        title: "Create PR",
        description: "",
      }),
    ).rejects.toThrow("Check the repository’s pull requests before retrying.");
    expect(fetchImpl.mock.calls.map(([, options]) => (options as RequestInit).method)).toEqual(["POST", "GET", "GET"]);
  });

  test("skips PR creation reconciliation after the original connection is invalidated", async () => {
    const { manager, fetchImpl } = createManager();
    manager.setSnapshot({
      connections: [{ ...connection, profileId: "default", tokenRef: "cred:gh-main" }],
      pullRequests: {},
      inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
    } as never);
    fetchImpl.mockImplementationOnce(async () => {
      manager.invalidateConnection(connection.id, "default");
      throw new Error("Response lost");
    });
    await expect(
      manager.createPullRequestForWorkspace({
        connectionId: connection.id,
        owner: "acme",
        repo: "web",
        sourceBranch: "feature/audit",
        targetBranch: "main",
        title: "PR",
        description: "",
      }),
    ).rejects.toThrow("GitHub did not confirm whether it created the pull request");
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ method: "POST" });
  });

  test("records one failed user-initiated PR creation", async () => {
    const entries: Record<string, unknown>[] = [];
    const { manager, fetchImpl } = createManager({ auditLogStore: { logEntry: (entry) => entries.push(entry) } });
    manager.setSnapshot({
      connections: [{ ...connection, profileId: "default", tokenRef: "cred:gh-main" }],
      pullRequests: {},
      inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
    } as never);
    const baseFetch = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation(async (url, options) => {
      if (String(url).endsWith("/pulls") && (options as RequestInit | undefined)?.method === "POST") {
        return {
          ok: false,
          status: 403,
          headers: { get: () => null },
          json: async () => ({ message: "Write permission denied for private-draft-text" }),
          text: async () => JSON.stringify({ message: "Write permission denied for private-draft-text" }),
        };
      }
      return baseFetch!(url, options);
    });

    await expect(
      manager.createPullRequestForWorkspace({
        connectionId: "gh-main",
        owner: "acme",
        repo: "web",
        sourceBranch: "feature/audit",
        targetBranch: "main",
        title: "Create PR",
        description: "Denied creation",
        workspaceProfileId: "default",
      }),
    ).rejects.toThrow(/403/);

    expect(JSON.stringify(entries)).not.toContain("private-draft-text");
    expect(entries.filter((entry) => entry.category === "write")).toMatchObject([
      {
        operation: "createPullRequest",
        connectionId: "gh-main",
        success: false,
        errorMessage: "GitHub HTTP 403",
        userInitiated: true,
        statusCode: 403,
      },
    ]);
    expect(entries.filter((entry) => entry.category === "write")).toHaveLength(1);
  });
});
