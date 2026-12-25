import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { EventEmitter } from "node:events";
import { describe, expect, test, vi } from "vitest";
import { execFileText } from "./process-utils.js";
import { RemoteClientRegistry } from "./remote-client-registry.js";
import { buildRemoteCore } from "./remote-core.js";
import {
  AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL,
  azureClosedPrCleanupFinishedSchema,
  type AzureClosedPrCleanupFinished,
} from "../shared/azure-closed-pr-cleanup-events.js";
import type { AzureClosedPrCleanupResult } from "../shared/types/ipc-results.js";
import { createCredentialStore } from "./shared/credential-store.js";
import { shortPathKey } from "./azure-devops-utils.js";
import type { WorkspaceState } from "../shared/types/state.js";
import { captureLogCalls, logCallCapture } from "../../test/helpers/runtime-mocks.js";
import { registerRuntimeCleanup, tempPaths, createFixture, fixtures } from "../../test/helpers/runtime-harness.js";

vi.mock("./logger.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockLogger(importOriginal),
);
vi.mock("./account/account-manager.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockAccountManager(importOriginal),
);
vi.mock("./notifications/classifier.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClassifier(importOriginal),
);
vi.mock("./claude-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockClaudeHookConfig(importOriginal),
);
vi.mock("./opencode-hook-config.js", async (importOriginal) =>
  (await import("../../test/helpers/runtime-mocks.js")).mockOpencodeHookConfig(importOriginal),
);

registerRuntimeCleanup();

test.each(["review", "promoted Quick Fix"])("previews and safely removes a closed GitHub %s worktree", async (kind) => {
  const promoted = kind === "promoted Quick Fix";
  const branch = "feature/fix";
  const parentRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-gh-cleanup-")));
  tempPaths.push(parentRoot);
  const connectionId = "gh-cleanup";
  const connectionKey = shortPathKey(connectionId, "connection");
  const repository = "acme/web";
  const cacheRepoPath = path.join(parentRoot, "repos", connectionKey, shortPathKey(repository, "repository"));
  const worktreePath = promoted
    ? path.join(parentRoot, "quickfix", connectionKey, "acme-web", "feature-fix")
    : path.join(parentRoot, "reviews", connectionKey, "pr-42");
  await fs.mkdir(cacheRepoPath, { recursive: true });
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  const git = (...args: string[]) =>
    execFileText(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
      { cwd: cacheRepoPath },
    );
  await git("init", "--quiet");
  await git("commit", "--quiet", "--allow-empty", "-m", "PR head");
  if (promoted) await git("worktree", "add", "-b", branch, worktreePath);
  else await git("worktree", "add", "--detach", worktreePath);
  const head = (await git("rev-parse", "HEAD")).stdout.trim();
  const closedPullRequest = {
    headSha: head,
    repositoryId: "501",
    nodeId: "pr-node",
    restId: 700,
    closedAt: "",
    mergedAt: "",
  };
  const status = vi.fn(async () => closedPullRequest);
  let connectionRevision = 0;
  const fixture = await createFixture({
    initialState: {
      profiles: [
        { id: "default", name: "Default" },
        { id: "other", name: "Other" },
      ],
      windowSlots: [
        { id: "win-1", profileId: "default", activeWorkspaceId: "review" },
        { id: "win-other", profileId: "other", activeWorkspaceId: "" },
      ],
      workspaces: [
        { id: "github-root", kind: "github", cwd: parentRoot, profileId: "default" },
        {
          id: "review",
          kind: "terminal",
          cwd: worktreePath,
          profileId: "default",
          review: {
            provider: "github",
            connectionId,
            prKey: `${connectionId}:${repository}:42`,
            parentWorkspaceId: "github-root",
            repository: { fullName: repository, name: "web" },
            pullRequest: {
              id: 42,
              number: 42,
              ...(promoted && { nodeId: "pr-node", restId: 700 }),
              webUrl: "https://github.com/acme/web/pull/42",
              sourceRefName: branch,
            },
            checkout: { mode: "managed-worktree", rootPath: worktreePath, cacheRepoPath },
          },
        },
      ],
      settings: {
        integrations: {
          github: {
            enabled: true,
            connections: [
              {
                id: connectionId,
                profileId: "default",
                enabled: true,
                tokenRef: "cred:gh-cleanup",
                hostUrl: "https://github.com",
              },
            ],
          },
        },
      },
    },
    dependencies: {
      createCredentialStore: async (target: string) => {
        const credentials = await createCredentialStore(target);
        await credentials.setSecret("cred:gh-cleanup", "mock-token");
        return credentials;
      },
      GitHubManager: class extends EventEmitter {
        setIssuePollConnections() {}
        getSnapshot() {
          return { connections: [], inbox: {}, pullRequests: {}, trackedPullRequests: {}, sync: {} };
        }
        async sync() {
          return this.getSnapshot();
        }
        stopPolling() {}
        configurePolling() {}
        getConnectionScopeRevision = () => connectionRevision;
        verifyClosedPullRequestForCleanup = status;
      },
    },
    execFileTextImpl: execFileText,
  });
  fixtures.push(fixture);
  const cleanup = (confirmation?: string, windowId = "win-1") =>
    fixture.runtime.cleanupGitHubReviewWorktree("review", confirmation, windowId);
  await expect(cleanup(undefined, "remote:one")).rejects.toThrow("from the desktop");
  await expect(cleanup(undefined, "win-other")).rejects.toThrow("owned GitHub review worktree");
  expect(status).not.toHaveBeenCalled();
  status.mockImplementationOnce(async () => {
    connectionRevision += 1;
    return closedPullRequest;
  });
  await expect(cleanup()).rejects.toThrow("The workspace or GitHub connection changed during cleanup");
  const preview = await cleanup();
  expect(status).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: connectionId }),
    "mock-token",
    repository,
    42,
    "",
    promoted ? branch : undefined,
    promoted ? "pr-node" : undefined,
    promoted ? 700 : undefined,
  );
  expect(preview).toMatchObject({ path: worktreePath, confirmation: expect.any(String) });
  connectionRevision += 1;
  await expect(cleanup(preview.confirmation)).rejects.toThrow("worktree changed");
  connectionRevision -= 1;
  await expect(cleanup("0".repeat(64))).rejects.toThrow("worktree changed");
  status.mockResolvedValueOnce({ ...closedPullRequest, nodeId: "replacement-node" });
  await expect(cleanup(preview.confirmation)).rejects.toThrow("worktree changed");
  status.mockResolvedValueOnce({ ...closedPullRequest, restId: 701 });
  await expect(cleanup(preview.confirmation)).rejects.toThrow("worktree changed");
  status.mockRejectedValueOnce(new Error("The GitHub pull request is still open."));
  await expect(cleanup(preview.confirmation)).rejects.toThrow("still open");

  if (promoted) {
    await git("-C", worktreePath, "switch", "--detach");
    await expect(cleanup(preview.confirmation)).rejects.toThrow("no longer on the pull request's source branch");
    await git("-C", worktreePath, "switch", branch);
  }

  await git("-C", worktreePath, "commit", "--quiet", "--allow-empty", "-m", "Unpushed work");
  await expect(cleanup(preview.confirmation)).rejects.toThrow("local commits that are not on the remote");
  await git("-C", worktreePath, "reset", "--soft", head);

  const localFile = path.join(worktreePath, "local.txt");
  await fs.writeFile(localFile, "local work");
  await expect(cleanup(preview.confirmation)).rejects.toThrow("uncommitted changes");
  await fs.unlink(localFile);
  expect(fixture.store.getState().workspaces.some((workspace) => workspace.id === "review")).toBe(true);

  await expect(cleanup(preview.confirmation)).resolves.toMatchObject({ path: worktreePath, error: undefined });
  await expect(fs.stat(worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(fixture.store.getState().workspaces.some((workspace) => workspace.id === "review")).toBe(false);
  expect((await git("worktree", "list", "--porcelain")).stdout).not.toContain(worktreePath);
});

describe("Azure closed PR workspace cleanup", () => {
  type CleanupChildSpec = {
    id: string;
    prId: string;
    name?: string;
    cwd?: string;
    rootPath?: string;
    mode?: string;
    connectionId?: string;
    /** A quick fix that has no PR yet (workspace.quickfix set, empty prKey). */
    quickfix?: boolean;
  };
  type PrState = { status: string; lastMergeSourceCommitId: string };
  type StatusFor = (prId: string, connectionId: string) => Promise<string | PrState>;

  // Real git for the cleanup's local-work inspection: createFixture's default
  // execFileText answers every command with empty output, which would read
  // every checkout as clean and pushed.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const gitOnlyExecFileText = (file: string, args: string[], options: any) =>
    file === "git" ? execFileText(file, args, options) : Promise.resolve({ stdout: "", stderr: "" });

  /**
   * Make `dir` a real checkout of what is already there. `pushed` also points a
   * remote-tracking ref at HEAD, as fetching the PR's source branch does.
   */
  async function initCheckout(dir: string, { pushed = true } = {}): Promise<string> {
    await fs.mkdir(dir, { recursive: true });
    const git = async (...args: string[]) =>
      (
        await execFileText(
          "git",
          ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
          { cwd: dir },
        )
      ).stdout.trim();
    await git("init", "-q");
    await git("add", "-A");
    await git("commit", "-q", "--allow-empty", "-m", "PR head");
    const head = await git("rev-parse", "HEAD");
    if (pushed) await git("update-ref", "refs/remotes/origin/pr-source", head);
    return head;
  }

  function fakeAzureManager(statusFor: StatusFor) {
    return class extends EventEmitter {
      snapshot = {
        connections: [],
        inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
        trackedPullRequests: {},
        pullRequests: {},
        sync: { running: false, lastStartedAt: null, lastCompletedAt: null },
      };
      getSnapshot() {
        return structuredClone(this.snapshot);
      }
      async sync() {
        return this.getSnapshot();
      }
      async getPullRequestStatus(connectionId: string, _projectName: string, _repositoryId: string, prId: string) {
        const state = await statusFor(prId, connectionId);
        return typeof state === "string" ? { status: state, lastMergeSourceCommitId: "" } : state;
      }
      stopPolling() {}
      configurePolling() {}
    };
  }

  async function makeAzureCleanupFixture(statusFor: StatusFor, children: CleanupChildSpec[]) {
    const parentRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-ado-cleanup-"));
    tempPaths.push(parentRoot);
    const connectionId = "ado-cleanup";
    const ownedRootFor = (id: string) => path.join(parentRoot, "reviews", shortPathKey(id, "connection"));
    const ownedRoot = ownedRootFor(connectionId);
    // Like the real one (ensureWorkspace in runtime-provider-lifecycle.ts), the
    // profile's Azure workspace carries no connectionId: it parents the reviews
    // of every connection in the profile.
    const parent = {
      id: "azure-root",
      name: "Azure DevOps",
      kind: "azure",
      cwd: parentRoot,
      profileId: "default",
      panels: [],
    };
    const workspaces = [
      parent,
      ...children.map((child: CleanupChildSpec) => ({
        id: child.id,
        name: child.name || child.id,
        kind: "terminal",
        cwd: child.cwd || path.join(ownedRootFor(child.connectionId || connectionId), `pr-${child.prId}`),
        profileId: "default",
        panels: [],
        review: {
          provider: "azure-devops",
          parentWorkspaceId: "azure-root",
          connectionId: child.connectionId || connectionId,
          prKey: child.quickfix ? "" : `${child.connectionId || connectionId}:repo-1:${child.prId}`,
          project: { id: "project-1", name: "Platform" },
          repository: { id: "repo-1", name: "web-app" },
          pullRequest: { id: Number(child.prId), status: "completed" },
          checkout: {
            mode: child.mode || "managed-worktree",
            rootPath: child.rootPath || path.join(ownedRootFor(child.connectionId || connectionId), `pr-${child.prId}`),
            cacheRepoPath: parentRoot,
          },
        },
        quickfix: child.quickfix
          ? {
              connectionId: child.connectionId || connectionId,
              projectName: "Platform",
              repositoryId: "repo-1",
              repositoryName: "web-app",
              remoteUrl: "",
              baseBranch: "main",
              parentWorkspaceId: "azure-root",
            }
          : null,
      })),
    ];
    const fixture = await createFixture({
      initialState: {
        workspaces,
        activeWorkspaceId: "azure-root",
        profiles: [{ id: "default", name: "Default" }],
        windowSlots: [{ id: "win-1", profileId: "default", activeWorkspaceId: "azure-root" }],
        settings: {
          integrations: {
            azureDevops: {
              enabled: true,
              reviewRoot: parentRoot,
              defaultPollSeconds: 120,
              connections: [
                { id: connectionId, profileId: "default", enabled: true, tokenRef: "cred:ado-cleanup" },
                { id: "ado-second", profileId: "default", enabled: true, tokenRef: "cred:ado-second" },
              ],
            },
          },
        },
      },
      execFileTextImpl: gitOnlyExecFileText,
      dependencies: {
        AzureDevOpsManager: fakeAzureManager(statusFor),
        rmPath: (dirPath: string) => fs.rm(dirPath, { recursive: true, force: true }),
      },
    });
    fixtures.push(fixture);
    return { fixture, parentRoot, ownedRoot, children: workspaces.slice(1) };
  }

  type CleanupFixture = Awaited<ReturnType<typeof makeAzureCleanupFixture>>["fixture"];

  /** The next finished event, held to the schema the transports validate it with. */
  function nextCleanupFinished(fixture: CleanupFixture): Promise<AzureClosedPrCleanupFinished> {
    return new Promise((resolve) => {
      fixture.runtime.on(AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL, (event: unknown) =>
        resolve(azureClosedPrCleanupFinishedSchema.parse(event)),
      );
    });
  }

  /** Starts the cleanup the way a client does and waits for its summary, which arrives as an event. */
  async function runCleanup(fixture: CleanupFixture): Promise<AzureClosedPrCleanupResult> {
    const finished = nextCleanupFinished(fixture);
    await expect(fixture.runtime.cleanupAzureClosedPullRequests("azure-root", "win-1")).resolves.toEqual({
      started: true,
    });
    const event = await finished;
    if (!("result" in event)) throw new Error(`Cleanup failed unexpectedly: ${event.error}`);
    return event.result;
  }

  /** A PR status query that does not answer until the test says so. */
  function gatedStatus(status: string): { statusFor: StatusFor; release: () => void } {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      statusFor: async () => {
        await gate;
        return status;
      },
      release: () => release(),
    };
  }

  // A phone asks over the relay, which cancels a request whose response has not
  // started within 30 s; one closed PR takes 1–2 s. So the start answers before
  // the work, and every client learns the outcome from state + event instead.
  test("answers before the run finishes, shows the parent in-flight in the payload until the finished event", async () => {
    const { statusFor, release } = gatedStatus("completed");
    const { fixture, children } = await makeAzureCleanupFixture(statusFor, [{ id: "pr-slow", prId: "901" }]);
    await initCheckout(children[0].cwd);
    const broadcasts: Array<{ azureClosedPrCleanup?: unknown }> = [];
    fixture.runtime.on("state:updated", (payload: { azureClosedPrCleanup?: unknown }) => broadcasts.push(payload));
    const finished = nextCleanupFinished(fixture);

    await expect(fixture.runtime.cleanupAzureClosedPullRequests("azure-root", "win-1")).resolves.toEqual({
      started: true,
    });

    // Parked on the PR status query: answered, nothing deleted yet.
    expect(fixture.store.getState().workspaces.some((workspace: { id: string }) => workspace.id === "pr-slow")).toBe(
      true,
    );
    const running = { parentWorkspaceIds: ["azure-root"], lastRuns: [] };
    expect(fixture.runtime.getPayload().azureClosedPrCleanup).toEqual(running);
    await vi.waitFor(() => expect(broadcasts.at(-1)?.azureClosedPrCleanup).toEqual(running));
    await expect(fixture.runtime.cleanupAzureClosedPullRequests("azure-root", "win-1")).rejects.toThrow(
      "already running",
    );

    release();
    const event = await finished;
    expect(event).toEqual({
      runId: expect.any(String),
      parentWorkspaceId: "azure-root",
      profileId: "default",
      finishedAt: expect.any(String),
      result: { deleted: 1, skipped: [], errors: [] },
    });
    // The outcome stays in the payload for a client that missed the event.
    const done = { parentWorkspaceIds: [], lastRuns: [event] };
    expect(fixture.runtime.getPayload().azureClosedPrCleanup).toEqual(done);
    await vi.waitFor(() => expect(broadcasts.at(-1)?.azureClosedPrCleanup).toEqual(done));
    expect(fixture.store.getState().workspaces.some((workspace: { id: string }) => workspace.id === "pr-slow")).toBe(
      false,
    );
    await expect(fs.access(children[0].cwd)).rejects.toThrow();
  });

  test("keeps only each parent's last run, every run under its own id", async () => {
    const { fixture } = await makeAzureCleanupFixture(async () => "active", [{ id: "pr-open", prId: "904" }]);

    const first = nextCleanupFinished(fixture);
    await fixture.runtime.cleanupAzureClosedPullRequests("azure-root", "win-1");
    const firstRun = await first;
    const second = nextCleanupFinished(fixture);
    await fixture.runtime.cleanupAzureClosedPullRequests("azure-root", "win-1");
    const secondRun = await second;

    expect(secondRun.runId).not.toBe(firstRun.runId);
    expect(fixture.runtime.getPayload().azureClosedPrCleanup.lastRuns).toEqual([secondRun]);
  });

  // The cleanup is provider-neutral: a GitLab inbox is cleaned by the same rules, its run carries `provider` on the
  // generic channel and never reaches the Azure-only one older clients listen to.
  test("a GitLab inbox: merged MR checkouts are deleted, open ones are kept, the run names its provider", async () => {
    const parentRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-gl-cleanup-"));
    tempPaths.push(parentRoot);
    const connectionId = "gl-cleanup";
    const ownedRoot = path.join(parentRoot, "reviews", shortPathKey(connectionId, "connection"));
    const child = (id: string, iid: number) => {
      const cwd = path.join(ownedRoot, `mr-42-${iid}`);
      return {
        id,
        name: id,
        kind: "terminal",
        cwd,
        profileId: "default",
        panels: [],
        review: {
          provider: "gitlab",
          parentWorkspaceId: "gitlab-root",
          connectionId,
          prKey: `${connectionId}:42:${iid}`,
          repository: { id: "42", projectId: 42, fullName: "group/web" },
          pullRequest: { id: iid, iid },
          checkout: { mode: "managed-worktree", rootPath: cwd, cacheRepoPath: parentRoot },
        },
        quickfix: null,
      };
    };
    const children = [child("mr-merged", 7), child("mr-open", 8)];
    for (const c of children) await initCheckout(c.cwd);
    const stateByIid: Record<string, string> = { "7": "merged", "8": "open" };
    const statusCalls: Array<{ prKey: string; profileId?: string }> = [];
    class FakeGitLab extends EventEmitter {
      getSnapshot() {
        return {
          connections: [],
          inbox: { needsMyReview: [], myPullRequests: [], recentlyUpdated: [], needsAttention: [] },
          trackedPullRequests: {},
          pullRequests: {},
          sync: { running: false, lastStartedAt: null, lastCompletedAt: null },
        };
      }
      async sync() {
        return this.getSnapshot();
      }
      // The cleanup reads one merge request directly; the heavy detail load must never be used for it.
      async ensurePullRequestDetail() {
        throw new Error("the cleanup must not load the full merge request detail");
      }
      async getPullRequestStatus(prKey: string, opts: { callerProfileId?: string }) {
        statusCalls.push({ prKey, profileId: opts.callerProfileId });
        const state = stateByIid[prKey.split(":")[2]];
        return { status: state === "open" ? "active" : state, lastMergeSourceCommitId: "" };
      }
      stopPolling() {}
      configurePolling() {}
      setReviewWorkspaceMetadataStore() {}
    }
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          { id: "gitlab-root", name: "GitLab", kind: "gitlab", cwd: parentRoot, profileId: "default", panels: [] },
          ...children,
        ],
        activeWorkspaceId: "gitlab-root",
        profiles: [{ id: "default", name: "Default" }],
        windowSlots: [{ id: "win-1", profileId: "default", activeWorkspaceId: "gitlab-root" }],
        settings: {
          integrations: {
            gitlab: {
              enabled: true,
              reviewRoot: parentRoot,
              defaultPollSeconds: 120,
              connections: [{ id: connectionId, profileId: "default", enabled: true, tokenRef: "cred:gl-cleanup" }],
            },
          },
        },
      },
      execFileTextImpl: gitOnlyExecFileText,
      dependencies: {
        GitLabManager: FakeGitLab,
        rmPath: (dirPath: string) => fs.rm(dirPath, { recursive: true, force: true }),
      },
    });
    fixtures.push(fixture);
    const azureEvents: unknown[] = [];
    fixture.runtime.on(AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL, (event: unknown) => azureEvents.push(event));
    const finished = new Promise<unknown>((resolve) =>
      fixture.runtime.on("closed-pr-cleanup:finished", (event: unknown) => resolve(event)),
    );

    await expect(fixture.runtime.cleanupClosedPullRequests("gitlab", "gitlab-root", "win-1")).resolves.toEqual({
      started: true,
    });
    const event = (await finished) as { provider: string; result: { deleted: number; skipped: unknown[] } };

    expect(event.provider).toBe("gitlab");
    expect(event.result.deleted).toBe(1);
    expect(event.result.skipped).toEqual([{ workspaceId: "mr-open", name: "mr-open", reason: "PR is still active." }]);
    const ids = fixture.store.getState().workspaces.map((w: { id: string }) => w.id);
    expect(ids).toContain("mr-open");
    expect(ids).not.toContain("mr-merged");
    expect(azureEvents).toEqual([]);
    expect(statusCalls.map((call) => call.profileId)).toEqual(["default", "default"]);
    // The route older clients know names only the parent: it resolves the provider from that workspace.
    await expect(fixture.runtime.cleanupClosedPullRequests("github", "gitlab-root", "win-1")).rejects.toThrow(
      /GitHub workspace was not found|not available for GitHub/u,
    );
  });

  test("started from a phone, in-flight parents and last runs reach only remote cores bound to its profile", async () => {
    const { statusFor, release } = gatedStatus("completed");
    const { fixture, children } = await makeAzureCleanupFixture(statusFor, [{ id: "pr-phone", prId: "902" }]);
    await initCheckout(children[0].cwd);
    fixture.store.getState().profiles.push({ id: "other", name: "Other", color: "#123456", workspaceIds: [] });
    const registry = new RemoteClientRegistry();
    fixture.runtime.setRemoteClientRegistry(registry);
    registry.getOrCreate("phone-default", fixture.store.getState(), "default");
    registry.getOrCreate("phone-other", fixture.store.getState(), "other");
    // What the server sends a protocol-2 client (every mobile session is one).
    const coreFor = (clientId: string) =>
      buildRemoteCore(registry.composePayload(clientId, fixture.runtime.getPayload()) as Record<string, unknown>);
    const finished = nextCleanupFinished(fixture);

    await expect(fixture.runtime.cleanupAzureClosedPullRequests("azure-root", "remote:phone-default")).resolves.toEqual(
      { started: true },
    );

    expect(coreFor("phone-default").azureClosedPrCleanup).toEqual({ parentWorkspaceIds: ["azure-root"], lastRuns: [] });
    expect(coreFor("phone-other").azureClosedPrCleanup).toEqual({ parentWorkspaceIds: [], lastRuns: [] });

    release();
    const event = await finished;
    expect(event).toMatchObject({ profileId: "default", result: { deleted: 1, skipped: [], errors: [] } });
    expect(coreFor("phone-default").azureClosedPrCleanup).toEqual({ parentWorkspaceIds: [], lastRuns: [event] });
    expect(coreFor("phone-other").azureClosedPrCleanup).toEqual({ parentWorkspaceIds: [], lastRuns: [] });
  });

  // The caller is authorized once, at the start. What it does afterwards is no
  // reason to stop — and "the active profile changed" was untrue when a phone
  // session had simply ended.
  test("a phone session that ends mid-run does not stop the run", async () => {
    const { statusFor, release } = gatedStatus("completed");
    const { fixture, children } = await makeAzureCleanupFixture(statusFor, [{ id: "pr-left", prId: "905" }]);
    await initCheckout(children[0].cwd);
    const registry = new RemoteClientRegistry();
    fixture.runtime.setRemoteClientRegistry(registry);
    registry.getOrCreate("phone-default", fixture.store.getState(), "default");
    const finished = nextCleanupFinished(fixture);

    await fixture.runtime.cleanupAzureClosedPullRequests("azure-root", "remote:phone-default");
    // What remote-server.ts endMobileSession does when the session expires or is revoked.
    registry.remove("phone-default");
    release();

    expect(await finished).toMatchObject({ result: { deleted: 1, skipped: [], errors: [] } });
    await expect(fs.access(children[0].cwd)).rejects.toThrow();
  });

  test("a desktop window that switches profile mid-run does not stop the run", async () => {
    const { statusFor, release } = gatedStatus("completed");
    const { fixture, children } = await makeAzureCleanupFixture(statusFor, [{ id: "pr-switch", prId: "906" }]);
    await initCheckout(children[0].cwd);
    fixture.store.getState().profiles.push({ id: "other", name: "Other", color: "#123456", workspaceIds: [] });
    const finished = nextCleanupFinished(fixture);

    await fixture.runtime.cleanupAzureClosedPullRequests("azure-root", "win-1");
    await fixture.runtime.activateProfileInWindow("other", "win-1");
    expect(fixture.store.getState().windowSlots.find((slot: { id: string }) => slot.id === "win-1")?.profileId).toBe(
      "other",
    );
    release();

    expect(await finished).toMatchObject({ result: { deleted: 1, skipped: [], errors: [] } });
    await expect(fs.access(children[0].cwd)).rejects.toThrow();
  });

  test("a listener that throws on the finished event is logged, not an unhandled rejection", async () => {
    const logs = captureLogCalls();
    try {
      const { fixture } = await makeAzureCleanupFixture(async () => "active", [{ id: "pr-open", prId: "908" }]);
      const finished = nextCleanupFinished(fixture);
      fixture.runtime.on(AZURE_CLOSED_PR_CLEANUP_FINISHED_CHANNEL, () => {
        throw new Error("listener broke");
      });

      await fixture.runtime.cleanupAzureClosedPullRequests("azure-root", "win-1");
      const event = await finished;

      await vi.waitFor(() =>
        expect(logs).toContainEqual(
          expect.objectContaining({
            level: "error",
            message: "azure closed PR cleanup result could not be published",
            meta: expect.objectContaining({ runId: event.runId, err: "listener broke" }),
          }),
        ),
      );
      // The run still finished: not running, and its outcome is kept.
      expect(fixture.runtime.getPayload().azureClosedPrCleanup).toEqual({ parentWorkspaceIds: [], lastRuns: [event] });
    } finally {
      logCallCapture.current = null;
    }
  });

  test("a last run older than a day is no longer offered to clients", async () => {
    const { fixture } = await makeAzureCleanupFixture(async () => "active", [{ id: "pr-open", prId: "909" }]);
    const finished = nextCleanupFinished(fixture);
    await fixture.runtime.cleanupAzureClosedPullRequests("azure-root", "win-1");
    const event = await finished;
    const finishedAt = Date.parse(event.finishedAt);

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(finishedAt + 23 * 60 * 60 * 1000);
      expect(fixture.runtime.getPayload().azureClosedPrCleanup.lastRuns).toEqual([event]);
      vi.setSystemTime(finishedAt + 24 * 60 * 60 * 1000 + 1);
      expect(fixture.runtime.getPayload().azureClosedPrCleanup.lastRuns).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("an unexpected failure ends the run with an error event and an error log line", async () => {
    const logs = captureLogCalls();
    try {
      // Every failure the run anticipates is caught per workspace. A PR status
      // that is not a string is not anticipated: formatting the skip reason
      // throws outside those catches.
      const malformedStatus = {
        status: {
          [Symbol.toPrimitive]: () => {
            throw new Error("malformed PR status");
          },
        },
        lastMergeSourceCommitId: "",
      } as unknown as PrState;
      const { fixture, children } = await makeAzureCleanupFixture(
        async () => malformedStatus,
        [{ id: "pr-odd", prId: "903" }],
      );
      await initCheckout(children[0].cwd);
      const finished = nextCleanupFinished(fixture);

      await expect(fixture.runtime.cleanupAzureClosedPullRequests("azure-root", "win-1")).resolves.toEqual({
        started: true,
      });

      const event = await finished;
      expect(event).toEqual({
        runId: expect.any(String),
        parentWorkspaceId: "azure-root",
        profileId: "default",
        finishedAt: expect.any(String),
        error: "malformed PR status",
      });
      expect(fixture.runtime.getPayload().azureClosedPrCleanup).toEqual({ parentWorkspaceIds: [], lastRuns: [event] });
      expect(logs).toContainEqual(
        expect.objectContaining({
          level: "error",
          message: "azure closed PR cleanup failed unexpectedly",
          meta: expect.objectContaining({ parentWorkspaceId: "azure-root", err: "malformed PR status" }),
        }),
      );
      expect(fixture.store.getState().workspaces.some((workspace: { id: string }) => workspace.id === "pr-odd")).toBe(
        true,
      );
    } finally {
      logCallCapture.current = null;
    }
  });

  test("names a review with incomplete PR details as such, not as an external checkout", async () => {
    const { fixture, children } = await makeAzureCleanupFixture(async () => {
      throw new Error("must not query a PR whose details are incomplete");
    }, [{ id: "pr-partial", prId: "907" }]);
    await initCheckout(children[0].cwd);
    const partial = fixture.store
      .getState()
      .workspaces.find((workspace: WorkspaceState) => workspace.id === "pr-partial") as WorkspaceState;
    partial.review!.project = null;

    const result = await runCleanup(fixture);

    expect(result.skipped).toEqual([
      {
        workspaceId: "pr-partial",
        name: "pr-partial",
        reason: "Workspace's pull request details are missing or inconsistent.",
      },
    ]);
    await expect(fs.access(children[0].cwd)).resolves.toBeUndefined();
  });

  test("preflights ownership, rechecks after PTY teardown, and removes a completed managed checkout", async () => {
    const { fixture, ownedRoot, children } = await makeAzureCleanupFixture(
      async () => "completed",
      [{ id: "pr-123", prId: "123" }],
    );
    const diskPath = children[0].cwd;
    await fs.mkdir(diskPath, { recursive: true });
    await fs.writeFile(path.join(diskPath, "file.txt"), "owned");
    await initCheckout(diskPath);

    const result = await runCleanup(fixture);

    expect(result).toEqual({ deleted: 1, skipped: [], errors: [] });
    expect(fixture.store.getState().workspaces.some((workspace: { id: string }) => workspace.id === "pr-123")).toBe(
      false,
    );
    await expect(fs.access(diskPath)).rejects.toThrow();
    expect(ownedRoot).toContain("reviews");
  });

  test("cleans reviews of every connection under the profile's Azure workspace", async () => {
    const statusCalls: string[] = [];
    const { fixture, children } = await makeAzureCleanupFixture(
      async (prId, connectionId) => {
        statusCalls.push(`${connectionId}:${prId}`);
        return "completed";
      },
      [
        { id: "pr-first", prId: "301" },
        { id: "pr-second", prId: "302", connectionId: "ado-second" },
      ],
    );
    for (const child of children) await initCheckout(child.cwd);

    const result = await runCleanup(fixture);

    expect(result).toEqual({ deleted: 2, skipped: [], errors: [] });
    expect(statusCalls).toEqual(["ado-cleanup:301", "ado-second:302"]);
    for (const child of children) await expect(fs.access(child.cwd)).rejects.toThrow();
  });

  test("skips a review whose connection is no longer configured without querying or deleting it", async () => {
    const { fixture, children } = await makeAzureCleanupFixture(async () => {
      throw new Error("must not query a PR of a removed connection");
    }, [{ id: "pr-orphan", prId: "401", connectionId: "ado-removed" }]);
    await fs.mkdir(children[0].cwd, { recursive: true });

    const result = await runCleanup(fixture);

    expect(result.deleted).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.skipped).toEqual([
      expect.objectContaining({ workspaceId: "pr-orphan", reason: expect.stringContaining("no longer configured") }),
    ]);
    await expect(fs.access(children[0].cwd)).resolves.toBeUndefined();
  });

  test("skips linked external checkouts without removing their workspace", async () => {
    const externalRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-ado-external-"));
    tempPaths.push(externalRoot);
    const { fixture, children } = await makeAzureCleanupFixture(async () => {
      throw new Error("must not query an external checkout");
    }, [{ id: "pr-external", prId: "123", cwd: externalRoot, rootPath: externalRoot }]);

    const result = await runCleanup(fixture);

    expect(result.deleted).toBe(0);
    expect(result.skipped).toEqual([
      expect.objectContaining({ workspaceId: "pr-external", reason: expect.stringContaining("external or unmanaged") }),
    ]);
    expect(
      fixture.store.getState().workspaces.some((workspace: { id: string }) => workspace.id === "pr-external"),
    ).toBe(true);
    await expect(fs.access(externalRoot)).resolves.toBeUndefined();
  });

  test("does not inspect or delete a matching review workspace from another profile", async () => {
    const statusCalls: string[] = [];
    const { fixture, children, ownedRoot } = await makeAzureCleanupFixture(
      async (prId) => {
        statusCalls.push(prId);
        return "completed";
      },
      [{ id: "pr-default", prId: "201" }],
    );
    await initCheckout(children[0].cwd);
    const otherProfilePath = path.join(ownedRoot, "other-profile-pr");
    await fs.mkdir(otherProfilePath, { recursive: true });
    fixture.store.getState().profiles.push({ id: "other", name: "Other", color: "#123456", workspaceIds: [] });
    const defaultChild = children[0] as unknown as WorkspaceState;
    if (!defaultChild.review?.checkout) throw new Error("Expected a managed review checkout.");
    const otherProfileWorkspace: WorkspaceState = {
      ...defaultChild,
      id: "pr-other-profile",
      profileId: "other",
      cwd: otherProfilePath,
      review: { ...defaultChild.review, checkout: { ...defaultChild.review.checkout, rootPath: otherProfilePath } },
    };
    fixture.store.getState().workspaces.push(otherProfileWorkspace);

    const result = await runCleanup(fixture);

    expect(result).toEqual({ deleted: 1, skipped: [], errors: [] });
    expect(statusCalls).toEqual(["201"]);
    expect(
      fixture.store.getState().workspaces.some((workspace: { id: string }) => workspace.id === "pr-other-profile"),
    ).toBe(true);
    await expect(fs.access(otherProfilePath)).resolves.toBeUndefined();
  });

  test("continues after a PR status API error and aggregates it with later successes", async () => {
    const { fixture, ownedRoot, children } = await makeAzureCleanupFixture(
      async (prId) => {
        if (prId === "101") throw new Error("Azure unavailable");
        return "abandoned";
      },
      [
        { id: "pr-101", prId: "101" },
        { id: "pr-102", prId: "102" },
      ],
    );
    for (const child of children) await initCheckout(child.cwd);

    const result = await runCleanup(fixture);

    expect(result.deleted).toBe(1);
    expect(result.errors).toEqual([
      expect.objectContaining({ workspaceId: "pr-101", error: expect.stringContaining("Azure unavailable") }),
    ]);
    expect(fixture.store.getState().workspaces.some((workspace: { id: string }) => workspace.id === "pr-101")).toBe(
      true,
    );
    expect(fixture.store.getState().workspaces.some((workspace: { id: string }) => workspace.id === "pr-102")).toBe(
      false,
    );
    await expect(fs.access(path.join(ownedRoot, "pr-102"))).rejects.toThrow();
  });

  test("leaves a closed PR's checkout that holds uncommitted edits, unpushed commits or another workspace", async () => {
    const { fixture, children } = await makeAzureCleanupFixture(
      async () => "completed",
      [
        { id: "pr-dirty", prId: "501" },
        { id: "pr-unpushed", prId: "502" },
        { id: "pr-nested", prId: "503" },
      ],
    );
    const [dirty, unpushed, nested] = children;
    await initCheckout(dirty.cwd);
    await fs.writeFile(path.join(dirty.cwd, "notes.txt"), "work in progress");
    await initCheckout(unpushed.cwd, { pushed: false });
    await initCheckout(nested.cwd);
    // A task worktree created on the review lives inside its checkout.
    fixture.store.getState().workspaces.push({
      ...(nested as unknown as WorkspaceState),
      id: "task-in-review",
      name: "Address review comments",
      cwd: path.join(nested.cwd, ".strideterm", "tree", "fix-comments"),
      review: null,
    });

    const result = await runCleanup(fixture);

    expect(result.deleted).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.skipped).toEqual([
      expect.objectContaining({ workspaceId: "pr-dirty", reason: expect.stringContaining("uncommitted changes") }),
      expect.objectContaining({ workspaceId: "pr-unpushed", reason: expect.stringContaining("not on the remote") }),
      expect.objectContaining({ workspaceId: "pr-nested", reason: expect.stringContaining("Address review comments") }),
    ]);
    for (const child of children) await expect(fs.access(child.cwd)).resolves.toBeUndefined();
  });

  test("deletes a merged checkout whose source branch was pruned when HEAD is the PR's last commit", async () => {
    let head = "";
    const { fixture, children } = await makeAzureCleanupFixture(
      async () => ({ status: "completed", lastMergeSourceCommitId: head }),
      [{ id: "pr-pruned", prId: "601" }],
    );
    head = await initCheckout(children[0].cwd, { pushed: false });

    const result = await runCleanup(fixture);

    expect(result).toEqual({ deleted: 1, skipped: [], errors: [] });
    await expect(fs.access(children[0].cwd)).rejects.toThrow();
  });

  test("removes a quick fix promoted to a PR and leaves quick fixes that have no PR alone", async () => {
    const statusCalls: string[] = [];
    const { fixture, parentRoot } = await makeAzureCleanupFixture(
      async (prId) => {
        statusCalls.push(prId);
        return "completed";
      },
      [
        { id: "qf-promoted", prId: "701" },
        { id: "qf-open", prId: "0", quickfix: true },
      ],
    );
    // createPullRequest promotion keeps the quick fix's own checkout:
    // quickfix/<connection>/<repo>/<branch>, not reviews/<connection>/pr-<id>.
    const quickfixDir = (branch: string) =>
      path.join(parentRoot, "quickfix", shortPathKey("ado-cleanup", "connection"), "web-app", branch);
    for (const [id, branch] of [
      ["qf-promoted", "fix-login"],
      ["qf-open", "fix-logout"],
    ]) {
      const workspace = fixture.store.getState().workspaces.find((item: WorkspaceState) => item.id === id);
      if (!workspace?.review?.checkout) throw new Error(`Expected a managed checkout for ${id}.`);
      workspace.cwd = quickfixDir(branch);
      workspace.review.checkout.rootPath = quickfixDir(branch);
      await initCheckout(workspace.cwd);
    }

    const result = await runCleanup(fixture);

    expect(result).toEqual({ deleted: 1, skipped: [], errors: [] });
    expect(statusCalls).toEqual(["701"]);
    await expect(fs.access(quickfixDir("fix-login"))).rejects.toThrow();
    await expect(fs.access(quickfixDir("fix-logout"))).resolves.toBeUndefined();
  });

  test("skips, rather than fails on, a PR Azure DevOps no longer knows", async () => {
    const { fixture, children } = await makeAzureCleanupFixture(
      async () => "not-found",
      [{ id: "pr-gone", prId: "801" }],
    );
    await initCheckout(children[0].cwd);

    const result = await runCleanup(fixture);

    expect(result.deleted).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.skipped).toEqual([
      expect.objectContaining({ workspaceId: "pr-gone", reason: expect.stringContaining("no longer exists") }),
    ]);
    await expect(fs.access(children[0].cwd)).resolves.toBeUndefined();
  });
});
