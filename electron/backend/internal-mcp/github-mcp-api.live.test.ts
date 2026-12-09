/* eslint-disable @typescript-eslint/no-explicit-any -- test doubles are deliberately loosely typed */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import { GitHubManager } from "../github-manager.js";
import { createOperationRegistry } from "../operation-registry.js";
import { createGitHubHandlers } from "../runtime-github-handlers.js";
import { createGitHubInternalMcpApi, type GitHubMcpConnection } from "./github-mcp-api.js";

/**
 * Live check of the GitHub tools through the MCP API layer (the broker's `execute`), run with
 * `STRIDETERM_GH_LIVE=1` against the fixture repository only. The connection is scoped to that one repository, so
 * nothing else can be reached. The token is read in-process from `gh auth token` and never printed.
 *
 * It creates an issue, comments, labels, starts development into the SAME repository on a new branch (no agent),
 * pushes a trivial commit, opens a pull request that references the issue, comments a back-link, then closes the
 * pull request and the issue and deletes the branch. "A different repository" is only simulated: the fixture is
 * the single repository this test may touch, so the destination equals the issue's repository.
 */
const live = process.env.STRIDETERM_GH_LIVE === "1";
const REPO = "jstradej/strideterm-gh-fixture";
const run = promisify(execFile);

/** A stand-in for every runtime collaborator the live flow does not exercise. */
function lenient(): any {
  return new Proxy(function () {}, {
    get: (_target, key) => (key === "then" ? undefined : lenient()),
    apply: () => undefined,
  });
}

describe.skipIf(!live)("GitHub MCP tools (live)", () => {
  test("issue, comment, labels, development branch, pull request, back-link, cleanup", async () => {
    const token = (await run("gh", ["auth", "token"])).stdout.trim();
    const temp = await mkdtemp(path.join(tmpdir(), "strideterm-gh-mcp-live-"));
    const connection: GitHubMcpConnection & Record<string, unknown> = {
      id: "live",
      label: "Fixture",
      hostUrl: "https://github.com",
      apiBaseUrl: "https://api.github.com",
      tokenRef: "live-ref",
      repositoryFilters: [REPO],
      reviewRoot: path.join(temp, "review"),
      enabled: true,
      profileId: "p1",
    };
    const credentialStore = { getSecret: (ref: string) => (ref === "live-ref" ? token : "") };
    const audit: Array<Record<string, unknown>> = [];
    const manager = new GitHubManager({
      credentialStore: credentialStore as never,
      reviewStore: {
        getTrackedPullRequest: () => null,
        upsertTrackedPullRequest: async () => undefined,
        getState: () => ({ trackedPullRequests: {}, connections: {} }),
      } as never,
      auditLogStore: { logEntry: (entry: Record<string, unknown>) => audit.push(entry) } as never,
    });
    manager.setSnapshot({ ...manager.getSnapshot(), connections: [connection as never] });
    const state: any = { workspaces: [], tabTemplates: [], settings: {}, windowSlots: [], profiles: [{ id: "p1" }] };
    const log = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };
    const operations = createOperationRegistry({
      dir: path.join(temp, "operations"),
      log: log as never,
      emitFinished: () => undefined,
      onChange: () => undefined,
    });
    const handlers = createGitHubHandlers({
      ...lenient(),
      github: manager,
      store: { mutate: async (fn: (draft: unknown) => unknown) => fn(state) },
      getState: () => state,
      credentialStore,
      getGitHubConnections: () => [connection],
      getViewerProfileId: (viewer?: string) => (viewer === "agent:live" ? "p1" : null),
      getViewerActiveWorkspaceId: () => "",
      operations,
      log,
      broadcastState: () => undefined,
      refreshGitHub: async () => undefined,
      refreshGit: async () => undefined,
      registerGitWorkspaces: async () => undefined,
      ensureVisibleSession: () => undefined,
      mirrorRemoteViewerWorkspace: () => undefined,
      sessions: { syncWithState: () => undefined },
      markWorkspaceWorked: () => undefined,
    } as never);
    const api = createGitHubInternalMcpApi({
      handlers: handlers as never,
      connections: () => [connection],
      viewerProfile: (viewer) => (viewer === "agent:live" ? "p1" : null),
      operations,
      log,
      managedDataRoot: () => path.join(temp, "agent-data"),
      attachmentFolderLimits: () => ({ maxFiles: 50, maxMegabytes: 5 }),
      workspaceRoots: () => [],
      callerFlags: () => ({ githubMcpEnabled: true, jiraMcpEnabled: false, unattended: false }),
      finishDevelopment: async (input) => ({
        path: state.workspaces.find((workspace: { id: string }) => workspace.id === input.workspaceId)?.cwd ?? "",
      }),
    });
    const grant = {
      profileId: "p1",
      workspaceId: "ws-live",
      sessionId: "live",
      panelId: "p",
      command: "claude",
      githubEnabled: true,
    };
    const call = (operation: string, input: Record<string, unknown>) =>
      api.execute(grant, { operation, input }, () => undefined) as Promise<any>;
    const rest = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(`https://api.github.com${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return response.status;
    };

    let issueNumber = 0;
    let pullNumber = 0;
    const branch = `mcp-live-${Date.now()}`;
    try {
      // Only the fixture repository is reachable, whatever the agent asks for.
      await expect(
        call("github_get_issue", { repository: "jstradej/some-other-repo", number: 1 }),
      ).rejects.toMatchObject({
        code: "scope_denied",
      });
      const connections = await call("github_list_connections", {});
      expect(connections.connections).toEqual([expect.objectContaining({ id: "live", repositoryFilters: [REPO] })]);
      expect(JSON.stringify(connections)).not.toContain(token);

      // 1. create an issue with a label, comment on it, add a second label
      const created = await call("github_create_issue", {
        repository: REPO,
        title: "strIDEterm MCP live test (safe to ignore)",
        body: "Created by the GitHub MCP live test; it closes itself.",
        labels: ["documentation"],
      });
      issueNumber = created.number;
      console.info(`live test issue: ${REPO}#${issueNumber}`);
      expect(created.followUpFailed).toBeUndefined();
      const commented = await call("github_comment_issue", {
        repository: REPO,
        number: issueNumber,
        body: "First comment from the live test.",
      });
      expect(commented.posted).toBe(true);
      const labelled = await call("github_update_issue", {
        repository: REPO,
        number: issueNumber,
        addLabels: ["enhancement"],
      });
      expect(labelled.labels).toEqual(expect.arrayContaining(["documentation", "enhancement"]));
      const read = await call("github_get_issue", { repository: REPO, number: issueNumber });
      expect(read).toMatchObject({ state: "open", comments: { total: 1 } });
      expect(read.comments.items[0].body).toContain("First comment");

      // 2. start development into the same repository on a new branch, no agent
      const started = await call("github_start_development", {
        issue: { repository: REPO, number: issueNumber },
        destinationRepository: REPO,
        branch,
      });
      expect(started.status).toBe("running");
      let view: any;
      for (let attempt = 0; attempt < 240; attempt += 1) {
        view = api.operationGet({ profileId: "p1", workspaceId: "ws-live" }, started.operationId);
        if (view && view.status !== "running") break;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      expect(view, JSON.stringify(view?.error)).toMatchObject({
        status: "succeeded",
        result: { branch, agentMode: "none" },
      });
      const worktree: string = view.result.path;
      expect(worktree).toContain(temp);
      const workspace = state.workspaces.find((item: { id: string }) => item.id === view.result.workspaceId);
      expect(workspace.githubWorkItems?.[0]?.ref).toMatchObject({ repository: REPO, number: issueNumber });

      // 3. a trivial commit, pushed with the token carried in the environment (never argv)
      await writeFile(path.join(worktree, "mcp-live.txt"), `live test ${branch}\n`);
      const gitEnv = {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
        GIT_AUTHOR_NAME: "strIDEterm live test",
        GIT_AUTHOR_EMAIL: "live-test@example.invalid",
        GIT_COMMITTER_NAME: "strIDEterm live test",
        GIT_COMMITTER_EMAIL: "live-test@example.invalid",
      };
      await run("git", ["add", "mcp-live.txt"], { cwd: worktree, env: gitEnv });
      await run("git", ["commit", "-m", `Live test commit for #${issueNumber}`], { cwd: worktree, env: gitEnv });
      await run("git", ["push", "origin", `HEAD:refs/heads/${branch}`], { cwd: worktree, env: gitEnv });

      // 4. open the pull request referencing the issue, link back from the issue
      const pull = await call("github_create_pull_request", {
        repository: REPO,
        head: branch,
        base: "main",
        title: "strIDEterm MCP live test (safe to ignore)",
        body: "Opened by the GitHub MCP live test.",
        closes: `Refs ${REPO}#${issueNumber}`,
      });
      pullNumber = pull.number;
      console.info(`live test pull request: ${REPO}#${pullNumber}`);
      const backLink = await call("github_comment_issue", {
        repository: REPO,
        number: issueNumber,
        body: `Development started on ${branch}: ${pull.url}`,
      });
      expect(backLink.posted).toBe(true);
      const pullRead = await call("github_get_pull_request", { repository: REPO, number: pullNumber });
      expect(pullRead).toMatchObject({ state: "open", sourceBranch: branch, targetBranch: "main" });
      expect(pullRead.files).toEqual([expect.objectContaining({ path: "mcp-live.txt" })]);
      expect(pullRead.body).toContain(`Refs ${REPO}#${issueNumber}`);
      const pullComment = await call("github_comment_pull_request", {
        repository: REPO,
        number: pullNumber,
        body: "Live test PR comment.",
      });
      expect(pullComment.posted).toBe(true);

      // 5. close the pull request and the issue
      const closedPull = await call("github_pull_request_action", {
        repository: REPO,
        number: pullNumber,
        action: "close",
      });
      expect(closedPull.action).toBe("close");
      const closedIssue = await call("github_update_issue", {
        repository: REPO,
        number: issueNumber,
        state: "closed",
        stateReason: "not_planned",
      });
      expect(closedIssue.state).toBe("closed");

      // every write went through the GitHub audit path, none of them with the token
      expect(audit.length).toBeGreaterThan(0);
      expect(JSON.stringify(audit)).not.toContain(token);
    } finally {
      // cleanup runs even when an assertion failed above
      if (pullNumber) await rest("PATCH", `/repos/${REPO}/pulls/${pullNumber}`, { state: "closed" });
      if (issueNumber)
        await rest("PATCH", `/repos/${REPO}/issues/${issueNumber}`, { state: "closed", state_reason: "not_planned" });
      await rest("DELETE", `/repos/${REPO}/git/refs/heads/${branch}`);
      await rm(temp, { recursive: true, force: true });
    }
  }, 600_000);
});
