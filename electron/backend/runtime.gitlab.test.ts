import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { EventEmitter } from "node:events";
import { describe, expect, test, vi } from "vitest";
import { createSessionId } from "./default-state.js";
import { readFileSync } from "node:fs";
import { strayStatePayloadKeys } from "./remote-core.js";
import type { AppState } from "../shared/types/state.js";
import {
  registerRuntimeCleanup,
  createFixture,
  fixtures,
  tempPaths,
  watchOperation,
} from "../../test/helpers/runtime-harness.js";
import { readSourceFamily } from "../../test/helpers/source-family.js";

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

/* eslint-disable @typescript-eslint/no-explicit-any -- the runtime fixtures and broker replies are untyped test data */

describe("Jira issue pop-out profile resolution", () => {
  async function popoutFixture() {
    const fixture = await createFixture({
      initialState: {
        profiles: [
          { id: "default", name: "Default", workspaceIds: [] },
          { id: "other", name: "Other", workspaceIds: [] },
        ],
        activeWorkspaceId: "inbox-default",
        windowSlots: [
          { id: "win-default", profileId: "default", activeWorkspaceId: "inbox-default" },
          { id: "win-other", profileId: "other", activeWorkspaceId: "inbox-other" },
        ],
        workspaces: [
          { id: "inbox-default", name: "Jira", kind: "jira", profileId: "default", cwd: "/jira-default", panels: [] },
          { id: "inbox-other", name: "Jira", kind: "jira", profileId: "other", cwd: "/jira-other", panels: [] },
          { id: "term-default", name: "Shell", kind: "terminal", profileId: "default", cwd: "/work", panels: [] },
        ],
      },
    });
    fixtures.push(fixture);
    return fixture.runtime;
  }

  test("answers the caller's own profile for one of its Jira workspaces", async () => {
    const runtime = await popoutFixture();
    expect(runtime.resolveJiraIssuePopoutProfile("inbox-default", "win-default")).toBe("default");
    expect(runtime.resolveJiraIssuePopoutProfile("inbox-other", "win-other")).toBe("other");
  });

  test("refuses a workspace of another profile, a workspace that is not Jira, an unknown one and a caller without a window", async () => {
    const runtime = await popoutFixture();
    expect(() => runtime.resolveJiraIssuePopoutProfile("inbox-other", "win-default")).toThrow(/not available/);
    expect(() => runtime.resolveJiraIssuePopoutProfile("term-default", "win-default")).toThrow(/not available/);
    expect(() => runtime.resolveJiraIssuePopoutProfile("nope", "win-default")).toThrow(/not available/);
    expect(() => runtime.resolveJiraIssuePopoutProfile("inbox-default", "")).toThrow(/needs a desktop window/);
    expect(() => runtime.resolveJiraIssuePopoutProfile("inbox-default", "win-unknown")).toThrow(
      /needs a desktop window/,
    );
  });
});

describe("workspace groups", () => {
  const groupFixture = async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-group-"));
    tempPaths.push(cwd);
    const fixture = await createFixture({
      initialState: {
        profiles: [{ id: "default", name: "Default", workspaceIds: [] }],
        workspaces: [
          { id: "g", name: "Clients", kind: "group", profileId: "default", panels: [] },
          { id: "a", name: "A", kind: "manual", cwd, profileId: "default", groupId: "g", panels: [] },
          { id: "b", name: "B", kind: "manual", cwd, profileId: "default", groupId: "g", panels: [] },
          { id: "c", name: "C", kind: "manual", cwd, profileId: "default", panels: [] },
        ],
      },
    });
    fixtures.push(fixture);
    return { fixture, cwd };
  };
  const workspaceOf = (fixture: { store: { getState: () => AppState } }, id: string) =>
    fixture.store.getState().workspaces.find((workspace) => workspace.id === id);

  test("deleting a group frees its members and keeps them", async () => {
    const { fixture } = await groupFixture();

    await fixture.runtime.deleteWorkspace("g");

    expect(workspaceOf(fixture, "g")).toBeUndefined();
    expect(workspaceOf(fixture, "a")).toMatchObject({ id: "a" });
    expect(workspaceOf(fixture, "a")?.groupId).toBeUndefined();
    expect(workspaceOf(fixture, "b")?.groupId).toBeUndefined();
  });

  test("a group is never opened", async () => {
    const { fixture } = await groupFixture();

    await expect(fixture.runtime.activateWorkspace("g")).rejects.toThrow(/cannot be opened/);
    await expect(fixture.runtime.activateWorkspaceInWindow("g", "win-1")).rejects.toThrow(/cannot be opened/);
    expect(fixture.store.getState().activeWorkspaceId).not.toBe("g");
  });

  test("saving a member into a group files it, and saving a workspace as a group or back is refused", async () => {
    const { fixture } = await groupFixture();
    const c = workspaceOf(fixture, "c")!;

    await fixture.runtime.saveWorkspace({ ...c, groupId: "g" });
    expect(workspaceOf(fixture, "c")?.groupId).toBe("g");
    expect(fixture.store.getState().workspaces.map((workspace) => workspace.id)).toEqual(["g", "a", "b", "c"]);

    await expect(fixture.runtime.saveWorkspace({ ...c, kind: "group" })).rejects.toThrow(
      /cannot be turned into a group/,
    );
    await expect(fixture.runtime.saveWorkspace({ ...workspaceOf(fixture, "g")!, kind: "manual" })).rejects.toThrow(
      /cannot be turned into a group/,
    );
  });

  test("creating a group does not make it the active workspace or a recently worked one", async () => {
    const { fixture } = await groupFixture();
    const activeBefore = fixture.store.getState().activeWorkspaceId;

    await fixture.runtime.saveWorkspace({
      id: "g2",
      name: "More",
      kind: "group",
      profileId: "default",
      panels: [],
    });

    expect(workspaceOf(fixture, "g2")).toMatchObject({ kind: "group", cwd: "", panels: [] });
    expect(workspaceOf(fixture, "g2")?.lastWorkedAt).toBeUndefined();
    expect(fixture.store.getState().activeWorkspaceId).toBe(activeBefore);
  });

  test("a group cannot be placed in the workspace grid", async () => {
    const { fixture } = await groupFixture();

    await expect(fixture.runtime.enableWorkspaceGrid("cols", ["a", "g"])).rejects.toThrow(/cannot be placed/);
  });
});

// --- GitLab wiring (plan §5.11, §10, §13a) ---
describe("GitLab runtime wiring", () => {
  class FakeGitLabManager extends EventEmitter {
    declare options: Record<string, unknown>;
    constructor(options: Record<string, unknown> = {}) {
      super();
      this.options = options;
    }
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
    stopPolling() {}
    configurePolling() {}
    setReviewWorkspaceMetadataStore() {}
    async markPullRequestSeen() {}
    // The real lookup (gitlab-manager.test.ts) filters by profile first; the fake keeps just that and the host.
    findConnectionForRemote(remoteUrl: string, profileId: string, connections: Array<Record<string, string>> = []) {
      const connection = connections.find(
        (c) => (c.profileId || "default") === profileId && remoteUrl.startsWith(c.hostUrl),
      );
      return connection ? { connection, path: "" } : null;
    }
  }

  const slot = (id: string, profileId: string) => ({
    id,
    profileId,
    activeWorkspaceId: "",
    activeSessionId: "",
    bounds: { x: 0, y: 0, width: 1280, height: 800 },
    lastFocusedAt: 1000,
  });
  const glConnection = (id: string, profileId: string) => ({
    id,
    label: id,
    enabled: true,
    hostUrl: "https://gitlab.example.com",
    apiBaseUrl: "https://gitlab.example.com/api/v4",
    tokenRef: `cred:${id}`,
    profileId,
    token: { scopes: ["api"], expiresAt: null, granular: false, checkedAt: "now" },
  });

  test("getPayload carries the gitlab snapshot and gitlab is a known state payload key", async () => {
    const fixture = await createFixture({ dependencies: { GitLabManager: FakeGitLabManager } });
    fixtures.push(fixture);
    const payload = fixture.runtime.getPayload();
    expect(payload.gitlab).toEqual(
      expect.objectContaining({ pullRequests: {}, sync: expect.objectContaining({ running: false }) }),
    );
    expect(strayStatePayloadKeys(payload)).toEqual([]);
  });

  test("a window of profile A does not see profile B's GitLab connection, and never a token secret", async () => {
    const fixture = await createFixture({
      dependencies: { GitLabManager: FakeGitLabManager },
      initialState: {
        profiles: [
          { id: "default", name: "Default" },
          { id: "profile-a", name: "A" },
          { id: "profile-b", name: "B" },
        ],
        // Only profile A has a window open: B's connection must not reach the payload.
        windowSlots: [slot("win-a", "profile-a")],
        settings: {
          integrations: {
            gitlab: {
              enabled: true,
              reviewRoot: "",
              defaultPollSeconds: 120,
              connections: [glConnection("gl-a", "profile-a"), glConnection("gl-b", "profile-b")],
            },
          },
        },
      },
    });
    fixtures.push(fixture);

    const payload = fixture.runtime.getPayload();

    const connections = (payload.appState.settings.integrations as any).gitlab.connections as Array<{ id: string }>;
    expect(connections.map((c) => c.id)).toEqual(["gl-a"]);

    const git = (payload.git as any).connections as Array<{ id: string; provider: string }>;
    expect(git.map((c) => c.id)).toEqual(["gl-a"]);
    // The secret itself never travels: only its reference.
    expect(JSON.stringify(payload)).not.toMatch(/glpat-|"pat"/u);
  });

  test("git.connections tags every connection with its own provider (GitHub no longer reads as azure-devops)", async () => {
    const fixture = await createFixture({
      dependencies: { GitLabManager: FakeGitLabManager },
      initialState: {
        windowSlots: [slot("win-default", "default")],
        settings: {
          integrations: {
            azureDevops: {
              enabled: true,
              reviewRoot: "",
              defaultPollSeconds: 120,
              connections: [
                {
                  id: "az-1",
                  enabled: true,
                  orgUrl: "https://dev.azure.com/acme",
                  tokenRef: "cred:az-1",
                  profileId: "default",
                },
              ],
            },
            github: {
              enabled: true,
              reviewRoot: "",
              defaultPollSeconds: 120,
              connections: [
                {
                  id: "gh-1",
                  enabled: true,
                  hostUrl: "https://github.com",
                  tokenRef: "cred:gh-1",
                  profileId: "default",
                },
              ],
            },
            gitlab: {
              enabled: true,
              reviewRoot: "",
              defaultPollSeconds: 120,
              connections: [glConnection("gl-1", "default")],
            },
          },
        },
      },
    });
    fixtures.push(fixture);

    const connections = (fixture.runtime.getPayload().git as any).connections as Array<{
      id: string;
      provider: string;
    }>;
    expect(Object.fromEntries(connections.map((c) => [c.id, c.provider]))).toEqual({
      "az-1": "azure-devops",
      "gh-1": "github",
      "gl-1": "gitlab",
    });
  });

  test("gitProviderForRemote resolves the owning provider and connection in the workspace's own profile only", async () => {
    const fixture = await createFixture({
      dependencies: { GitLabManager: FakeGitLabManager },
      initialState: {
        profiles: [
          { id: "default", name: "Default" },
          { id: "profile-b", name: "B" },
        ],
        windowSlots: [slot("win-default", "default"), slot("win-b", "profile-b")],
        workspaces: [
          {
            id: "ws-default",
            name: "D",
            kind: "terminal",
            profileId: "default",
            cwd: "/tmp/d",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
        settings: {
          integrations: {
            gitlab: {
              enabled: true,
              reviewRoot: "",
              defaultPollSeconds: 120,
              connections: [glConnection("gl-b", "profile-b")],
            },
            github: {
              enabled: true,
              reviewRoot: "",
              defaultPollSeconds: 120,
              connections: [
                {
                  id: "gh-1",
                  enabled: true,
                  hostUrl: "https://github.com",
                  tokenRef: "cred:gh-1",
                  profileId: "default",
                },
              ],
            },
          },
        },
      },
    });
    fixtures.push(fixture);

    const gitlabRemote = "https://gitlab.example.com/group/project.git";
    // The only GitLab connection lives in profile B: the default profile's workspace must not match it.
    expect(fixture.runtime.gitProviderForRemote({ workspaceId: "ws-default", remoteUrl: gitlabRemote })).toBeNull();
    expect(fixture.runtime.gitProviderForRemote({ remoteUrl: gitlabRemote }, "win-b")).toEqual({
      provider: "gitlab",
      connectionId: "gl-b",
    });
    expect(
      fixture.runtime.gitProviderForRemote({ workspaceId: "ws-default", remoteUrl: "git@github.com:acme/web.git" }),
    ).toEqual({ provider: "github", connectionId: "gh-1" });
    // A window of another profile may not ask about this workspace.
    expect(() =>
      fixture.runtime.gitProviderForRemote({ workspaceId: "ws-default", remoteUrl: gitlabRemote }, "win-b"),
    ).toThrow(/Cross-profile/);
  });

  test.each(["azure", "github", "gitlab"])(
    "a %s inbox workspace is never a worktree parent (no git watcher / worktree scan on its review root)",
    async (kind) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-inbox-kind-"));
      tempPaths.push(root);
      await fs.mkdir(path.join(root, ".strideterm", "tree", "stray"), { recursive: true });
      const fixture = await createFixture({
        dependencies: { GitLabManager: FakeGitLabManager },
        initialState: {
          workspaces: [
            { id: "inbox", name: "Inbox", kind, cwd: root, profileId: "default", panels: [], activePanelId: "" },
          ],
        },
      });
      fixtures.push(fixture);

      await fixture.runtime.syncWorktrees();

      const adopted = fixture.runtime
        .getPayload()
        .appState.workspaces!.filter((w) => (w.notes || "").startsWith("Worktree of "));
      expect(adopted).toEqual([]);
    },
  );

  // --- §13a: every inbox kind is excluded from the git lifecycle, not only Azure ---
  test.each(["azure", "github", "gitlab"])(
    "refreshGit never reads a %s inbox workspace (targeted or bulk)",
    async (kind) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-inbox-refresh-"));
      tempPaths.push(root);
      const fixture = await createFixture({
        dependencies: { GitLabManager: FakeGitLabManager },
        initialState: {
          workspaces: [
            { id: "inbox", name: "Inbox", kind, cwd: root, profileId: "default", panels: [], activePanelId: "" },
            {
              id: "plain",
              name: "Plain",
              kind: "terminal",
              cwd: root,
              profileId: "default",
              panels: [],
              activePanelId: "",
            },
          ],
        },
      });
      fixtures.push(fixture);
      fixture.git.refreshArgs = [];

      await fixture.runtime.refreshGitState("inbox", { force: true });
      await fixture.runtime.refreshGitState("plain", { force: true });

      const refreshed = (fixture.git.refreshArgs as string[][]).flat();
      expect(refreshed).toContain("plain");
      expect(refreshed).not.toContain("inbox");
    },
  );

  test.each(["azure", "github", "gitlab"])(
    "deleting a review whose cache repo is a %s inbox's directory does not refresh that inbox",
    async (kind) => {
      const diskPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-inbox-delete-"));
      tempPaths.push(diskPath);
      const fixture = await createFixture({
        dependencies: { GitLabManager: FakeGitLabManager, rmPath: vi.fn().mockResolvedValue(undefined) },
        initialState: {
          workspaces: [
            { id: "inbox", name: "Inbox", kind, cwd: diskPath, profileId: "default", panels: [], activePanelId: "" },
            {
              id: "parent",
              name: "Parent",
              kind: "terminal",
              cwd: "/some/repo",
              profileId: "default",
              activePanelId: "shell",
              panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
            },
            {
              id: "review",
              name: "Review",
              kind: "terminal",
              cwd: diskPath,
              profileId: "default",
              activePanelId: "shell",
              panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
              review: {
                provider: "gitlab",
                prKey: "gl-1:1:1",
                parentWorkspaceId: "parent",
                checkout: { mode: "managed-worktree", rootPath: diskPath, cacheRepoPath: diskPath },
              },
            },
          ],
        },
      });
      fixtures.push(fixture);
      fixture.git.refreshArgs = [];
      fixture.git.invalidateCalls = [];

      await fixture.runtime.deleteWorkspace("review");

      expect((fixture.git.refreshArgs as string[][]).flat()).not.toContain("inbox");
      expect(fixture.git.invalidateCalls.map((c: { workspaceId: string | null }) => c.workspaceId)).not.toContain(
        "inbox",
      );
    },
  );

  test("refreshGit and syncTreeDirWatchers filter inbox kinds through the registry (source shape)", () => {
    const source = readSourceFamily("electron/backend/runtime.ts", "runtime-", 74);
    const bodyOf = (signature: string): string => {
      const start = source.indexOf(signature);
      expect(start, signature).toBeGreaterThan(-1);
      return source.slice(start, start + 2500);
    };
    expect(bodyOf("  async function refreshGit(")).toContain("isProviderInboxKind(workspace.kind)");
    expect(bodyOf("  function syncTreeDirWatchers()")).toContain("isProviderInboxKind(ws.kind)");
    expect(bodyOf("  function resolveDeleteRefreshTargets(")).toContain("isProviderInboxKind(ws.kind)");
  });

  test("a stored review context of an unknown provider makes the session env fail loudly (never Azure)", async () => {
    const workspace = {
      id: "review-ws",
      name: "Review",
      kind: "terminal",
      cwd: process.cwd(),
      profileId: "default",
      activePanelId: "agent",
      panels: [{ id: "agent", title: "Claude", command: "claude" }],
      review: { provider: "gitlab", prKey: "gl-1:1:1", connectionId: "gl-1" },
    };
    const fixture = await createFixture({
      dependencies: { GitLabManager: FakeGitLabManager },
      initialState: { workspaces: [workspace] },
    });
    fixtures.push(fixture);
    const getContext = fixture.reviewBridgeStore.getPullRequestContext as unknown as {
      mockReturnValue: (value: unknown) => void;
    };
    const context = (provider: string) => ({
      prKey: "gl-1:1:1",
      provider,
      rootPath: "/tmp/r",
      databasePath: "/tmp/r/db",
      exportDir: "/tmp/r/e",
      briefMarkdownPath: "/tmp/r/b.md",
      briefJsonPath: "/tmp/r/b.json",
    });

    const saved = fixture.store.getState().workspaces.find((item: any) => item.id === workspace.id)!;
    const sessionId = createSessionId(workspace.id, "agent");
    fixture.sessionManager.sessions.set(sessionId, {
      id: sessionId,
      status: "running",
      workspaceId: workspace.id,
      panelId: "agent",
      kind: "terminal",
    });
    const sessionEnv = () => fixture.sessionManager.getSessionEnv({ workspace: saved, sessionId });

    getContext.mockReturnValue(context("gitlab"));
    expect(sessionEnv().STRIDETERM_REVIEW_PROVIDER).toBe("gitlab");
    getContext.mockReturnValue(context("bitbucket"));
    expect(sessionEnv).toThrow(/Unknown review provider/);
  });

  test("closed-PR cleanup of a parent that is not a provider inbox is refused, not routed to Azure DevOps", async () => {
    const fixture = await createFixture({
      dependencies: { GitLabManager: FakeGitLabManager },
      initialState: {
        workspaces: [
          {
            id: "plain",
            name: "Plain",
            kind: "terminal",
            cwd: "/x",
            profileId: "default",
            panels: [],
            activePanelId: "",
          },
        ],
      },
    });
    fixtures.push(fixture);
    await expect(fixture.runtime.cleanupAzureClosedPullRequests("plain")).rejects.toThrow(/not a pull request inbox/);
    await expect(fixture.runtime.cleanupAzureClosedPullRequests("missing")).rejects.toThrow(/not a pull request inbox/);
  });

  // --- Defect: the review-bridge guard only looked in the Azure and GitHub slices ---
  test("syncReviewBridgePullRequest refuses a GitLab MR of another profile and an unknown one (fail closed)", async () => {
    class GitLabWithMr extends FakeGitLabManager {
      override getSnapshot() {
        return {
          ...super.getSnapshot(),
          pullRequests: { "gl-b:1:1": { prKey: "gl-b:1:1", profileId: "profile-b" } },
        };
      }
    }
    const fixture = await createFixture({
      dependencies: { GitLabManager: GitLabWithMr },
      initialState: {
        profiles: [
          { id: "default", name: "Default" },
          { id: "profile-a", name: "A" },
          { id: "profile-b", name: "B" },
        ],
        windowSlots: [slot("win-a", "profile-a"), slot("win-b", "profile-b")],
      },
    });
    fixtures.push(fixture);
    await expect(fixture.runtime.syncReviewBridgePullRequest({ prKey: "gl-b:1:1" }, "win-a")).rejects.toThrow(
      /Cross-profile refused/,
    );
    await expect(fixture.runtime.syncReviewBridgePullRequest({ prKey: "gl-x:9:9" }, "win-a")).rejects.toThrow(
      /Cross-profile refused/,
    );
    // The owner's profile passes the guard (it then fails later, because no provider knows this key).
    await expect(fixture.runtime.syncReviewBridgePullRequest({ prKey: "gl-b:1:1" }, "win-b")).rejects.not.toThrow(
      /Cross-profile refused/,
    );
  });

  // --- Capability persistence (onCapabilitiesProbed) ---
  describe("probed GitLab capabilities are persisted", () => {
    const capabilities = {
      requestChanges: "yes",
      autoMergeParam: "auto_merge",
      cancelAutoMerge: "cancel_auto_merge",
      approvalState: "yes",
    } as const;

    async function capabilityFixture(withStored: boolean) {
      const stored = { ...glConnection("gl-1", "default"), ...(withStored ? { capabilities } : {}) };
      const created: FakeGitLabManager[] = [];
      class Capturing extends FakeGitLabManager {
        constructor(options: Record<string, unknown> = {}) {
          super(options);
          created.push(this);
        }
      }
      const fixture = await createFixture({
        dependencies: { GitLabManager: Capturing },
        initialState: {
          windowSlots: [slot("win-default", "default")],
          settings: {
            integrations: {
              gitlab: { enabled: true, reviewRoot: "", defaultPollSeconds: 120, connections: [stored] },
            },
          },
        },
      });
      fixtures.push(fixture);
      const options = created[0]!.options as {
        onCapabilitiesProbed: (id: string, caps: typeof capabilities) => Promise<void>;
      };

      const storedCaps = () =>
        (fixture.store.getState().settings.integrations as any).gitlab.connections[0].capabilities;
      return { fixture, options, storedCaps };
    }

    test("the probe result lands on the stored connection and survives later mutations", async () => {
      const { fixture, options, storedCaps } = await capabilityFixture(false);
      // normalizeState does not mint capabilities for a connection that has none.
      expect(storedCaps()).toBeUndefined();
      await options.onCapabilitiesProbed("gl-1", capabilities);
      expect(storedCaps()).toEqual(capabilities);
      // An unrelated mutation (which runs normalizeState again) keeps the value and invents nothing new.
      await fixture.store.mutate((draft: AppState) => {
        draft.settings.integrations.gitlab.defaultPollSeconds = 240;
      });
      expect(storedCaps()).toEqual(capabilities);
    });

    test("a probe for a connection that was deleted meanwhile is dropped, not resurrected", async () => {
      const { fixture, options } = await capabilityFixture(false);
      await fixture.store.mutate((draft: AppState) => {
        draft.settings.integrations.gitlab.connections = [];
      });
      await options.onCapabilitiesProbed("gl-1", capabilities);
      expect(fixture.store.getState().settings.integrations.gitlab.connections).toEqual([]);
    });

    test("absent stays absent: nothing is written for a connection that was never probed", async () => {
      const { fixture, storedCaps } = await capabilityFixture(false);
      await fixture.store.mutate((draft: AppState) => {
        draft.settings.integrations.gitlab.defaultPollSeconds = 180;
      });
      expect(storedCaps()).toBeUndefined();
    });
  });
});

describe("agent handoff", () => {
  const SECRET_NOTE = "note-that-must-stay-private";
  const SCREEN = "screen-that-must-stay-private";
  let requests = 0;

  async function handoffFixture({ companion, workspace = {} }: { companion?: string; workspace?: object } = {}) {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-handoff-rt-")));
    tempPaths.push(cwd);
    const panels = [
      { id: "claude", title: "Claude", command: "claude", startup: "manual" },
      { id: "codex", title: "Codex", command: "codex", startup: "manual" },
      { id: "shell", title: "Shell", command: "bash", startup: "manual" },
    ];
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          { id: "src", name: "Source", cwd, panels, ...workspace },
          ...(companion
            ? [
                {
                  id: "loop",
                  name: "Loop",
                  kind: "task",
                  cwd,
                  panels: [{ id: "judge", title: "Judge", command: "claude", startup: "manual" }],
                  task: {
                    description: "x",
                    mode: "attached",
                    state: companion,
                    workerWorkspaceId: "src",
                    workerPanelId: "claude",
                    judgePanelId: "judge",
                  },
                },
              ]
            : []),
        ],
      },
    });
    fixtures.push(fixture);
    const { runtime, sessionManager } = fixture;
    const sessionId = "src:claude";
    for (const id of [sessionId, "src:codex"]) sessionManager.sessions.set(id, { id, status: "running" });
    const hook = (name: string, extra: object = {}) =>
      runtime.notifyAgentHook(sessionId, "", name, { session_id: "11111111-1111-1111-1111-111111111111", ...extra });
    const texts = () => sessionManager.writeCalls.map((call) => String(call.data));
    const operationFinished = watchOperation(fixture);
    const start = (extra: object = {}) =>
      runtime.startAgentHandoff({
        sessionId,
        mode: "ask",
        target: { kind: "files" },
        idempotencyKey: `handoff-key-${++requests}`,
        ...extra,
      });
    /** The agent has finished a turn: it can be asked. */
    const finishTurn = () => {
      hook("UserPromptSubmit");
      hook("Stop");
    };
    /** Plays the agent: confirms the message, writes the summary and ends its turn. */
    const answer = () => {
      const write = sessionManager.writeToSession.bind(sessionManager);
      sessionManager.writeToSession = (id: string, data: string) => {
        write(id, data);
        if (id !== sessionId || data !== "\r") return;
        hook("UserPromptSubmit");
        const request = texts().find((text) => text.startsWith("Read .strideterm/"))!;
        const directory = path.join(cwd, path.dirname(request.split(" ")[1]!));
        void fs.writeFile(path.join(directory, "HANDOFF.md"), "## Remaining\n- x\n## Next step\n- y\n").then(() => {
          hook("Stop");
        });
      };
    };
    return { ...fixture, cwd, sessionId, hook, texts, start, finishTurn, answer, operationFinished };
  }

  test("asks the agent with one Enter and starts the next agent on both files", async () => {
    const fixture = await handoffFixture();
    fixture.finishTurn();
    fixture.answer();
    fixture.sessionManager.emit("terminal:data", { sessionId: fixture.sessionId, data: `${SCREEN}\r\n` });
    const launches: string[] = [];
    const restart = fixture.sessionManager.restartSession.bind(fixture.sessionManager);
    fixture.sessionManager.restartSession = async (getState, id) => {
      const state = getState();
      const workspace = state.workspaces.find((item) => item.id === "src")!;
      const panel = workspace.panels.find((item) => `src:${item.id}` === id)!;
      launches.push(
        JSON.stringify(fixture.sessionManager.getSessionLaunch({ state, workspace, panel, sessionId: id })),
      );
      return restart(getState, id);
    };

    const { operationId } = await fixture.start({ note: SECRET_NOTE, target: { kind: "new-tab", provider: "codex" } });
    const finished = await fixture.operationFinished(operationId);

    expect(finished).toMatchObject({
      result: { summary: true, target: "new-tab", targetProvider: "codex", sourceSessionId: fixture.sessionId },
    });
    expect(fixture.texts().filter((text) => text === "\r")).toHaveLength(1);
    expect(launches).toHaveLength(1);
    expect(launches[0]).toContain("SNAPSHOT.md");
    expect(launches[0]).toContain("HANDOFF.md");
    expect(launches[0]).not.toContain(SECRET_NOTE);
    const directory = (finished as unknown as { result: { directory: string } }).result.directory;
    const snapshot = await fs.readFile(path.join(fixture.cwd, directory, "SNAPSHOT.md"), "utf8");
    expect(snapshot).toContain(SECRET_NOTE);
    expect(snapshot).toContain(SCREEN);
    const records = await fs.readdir(path.join(fixture.userDataPath, "operations"), { recursive: true });
    const persisted = await Promise.all(
      records.map((name) => fs.readFile(path.join(fixture.userDataPath, "operations", name), "utf8").catch(() => "")),
    );
    const published = JSON.stringify([persisted, finished, fixture.runtime.getPayload()]);
    expect(published).toContain(operationId);
    expect(published).not.toContain(SECRET_NOTE);
    expect(published).not.toContain(SCREEN);
  }, 20_000);

  test("an open tab gets the message without Enter and counts as holding text", async () => {
    const fixture = await handoffFixture();
    fixture.finishTurn();
    // The other tab could be asked itself, were its input line empty.
    for (const name of ["UserPromptSubmit", "Stop"])
      fixture.runtime.notifyAgentHook("src:codex", "", name, { session_id: "other" });
    const { operationId } = await fixture.start({
      mode: "snapshot",
      target: { kind: "open-tab", sessionId: "src:codex" },
    });
    await expect(fixture.operationFinished(operationId)).resolves.toMatchObject({
      result: { summary: false, target: "open-tab", targetSessionId: "src:codex" },
    });
    const written = fixture.sessionManager.writeCalls;
    expect(written.map((call) => call.sessionId)).toEqual(["src:codex"]);
    expect(written[0]!.data).toContain("SNAPSHOT.md");
    expect(written[0]!.data).not.toContain("\r");

    // An ask from that tab must not send the waiting text along.
    const asked = await fixture.start({ sessionId: "src:codex" });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await fixture.start({ sessionId: "src:codex", mode: "snapshot" });
    await fixture.operationFinished(asked.operationId);
    expect(fixture.sessionManager.writeCalls).toHaveLength(1);
  }, 20_000);

  test("a permission request between the text and the Enter keeps the Enter back", async () => {
    const fixture = await handoffFixture();
    fixture.finishTurn();
    const write = fixture.sessionManager.writeToSession.bind(fixture.sessionManager);
    fixture.sessionManager.writeToSession = (id: string, data: string) => {
      write(id, data);
      if (data.startsWith("Read "))
        fixture.runtime._handlePermissionRequestForTest({
          sessionId: id,
          payload: { tool_name: "Bash", tool_input: { command: "rm -rf build" } },
        });
    };
    const { operationId } = await fixture.start();
    await expect(fixture.operationFinished(operationId)).resolves.toMatchObject({
      result: { summary: false, noSummary: "not-ready" },
    });
    expect(fixture.texts().filter((text) => text.startsWith("Read "))).toHaveLength(1);
    expect(fixture.texts()).not.toContain("\r");
  }, 20_000);

  /** Starts an ask that must not send anything, then ends it with "Don't wait". */
  async function expectAskHeld(fixture: Awaited<ReturnType<typeof handoffFixture>>) {
    const { operationId } = await fixture.start();
    // Longer than the quiet time, the poll and the submit delay together.
    await new Promise((resolve) => setTimeout(resolve, 4_500));
    expect(fixture.texts().filter((text) => text.startsWith("Read "))).toEqual([]);
    await expect(fixture.start({ mode: "snapshot" })).resolves.toMatchObject({ operationId, replayed: true });
    await expect(fixture.operationFinished(operationId)).resolves.toMatchObject({
      result: { summary: false, noSummary: "skipped" },
    });
    expect(fixture.texts()).not.toContain("\r");
  }

  test("nothing is typed once the shell has the terminal back, whatever its prompt looks like", async () => {
    const fixture = await handoffFixture();
    Object.assign(fixture.sessionManager.sessions.get(fixture.sessionId), { commandTypedIntoShell: true });
    fixture.sessionManager.emit("terminal:data", { sessionId: fixture.sessionId, data: "\x1b]133;C\x07" });
    fixture.finishTurn();
    // The mark arrives in two pieces.
    fixture.sessionManager.emit("terminal:data", { sessionId: fixture.sessionId, data: "bye\r\n\x1b]13" });
    fixture.sessionManager.emit("terminal:data", { sessionId: fixture.sessionId, data: "3;D;1\x07❯ " });
    await expect(fixture.start()).rejects.toThrow("The agent has exited");
    expect(fixture.texts()).toEqual([]);
  });

  test("an open tab whose agent has no hooks takes the message although its shell reported a prompt first", async () => {
    const fixture = await handoffFixture();
    const mark = (data: string) =>
      fixture.sessionManager.emit("terminal:data", { sessionId: "src:codex", data: `\x1b]133;${data}\x07` });
    const target = { kind: "open-tab", sessionId: "src:codex" };
    Object.assign(fixture.sessionManager.sessions.get("src:codex"), { commandTypedIntoShell: true });
    // zsh reports a finished command before its first prompt.
    mark("D;0");
    mark("A");
    mark("C");
    const { operationId } = await fixture.start({ mode: "snapshot", target });
    await expect(fixture.operationFinished(operationId)).resolves.toMatchObject({ result: { target: "open-tab" } });
    mark("D;0");
    await expect(fixture.start({ mode: "snapshot", target })).rejects.toThrow("has exited");
    expect(fixture.sessionManager.writeCalls).toHaveLength(1);
  });

  test("a handoff cut off by a restart says where its files are", async () => {
    const fixture = await handoffFixture();
    fixture.finishTurn();
    fixture.hook("UserPromptSubmit");
    const { operationId } = await fixture.start();
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    const record = path.join(fixture.userDataPath, "operations");
    const copy = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-handoff-copy-"));
    tempPaths.push(copy);
    // What a killed process leaves behind: the record of a running operation.
    await fs.cp(record, path.join(copy, "operations"), { recursive: true });
    await fixture.start({ mode: "snapshot" });
    await fixture.operationFinished(operationId);
    const next = await createFixture({ dataDir: copy });
    fixtures.push(next);
    expect(JSON.stringify(next.runtime.getPayload().operations)).toContain("The runtime stopped during the handoff");
  }, 20_000);

  test("an agent typed into a shell that reports its marks is asked as usual", async () => {
    const fixture = await handoffFixture();
    Object.assign(fixture.sessionManager.sessions.get(fixture.sessionId), { commandTypedIntoShell: true });
    fixture.sessionManager.emit("terminal:data", { sessionId: fixture.sessionId, data: "\x1b]133;C\x07" });
    fixture.finishTurn();
    fixture.answer();
    const { operationId } = await fixture.start();
    await expect(fixture.operationFinished(operationId)).resolves.toMatchObject({ result: { summary: true } });
  }, 20_000);

  test("a draft typed while a permission request is open is not submitted", async () => {
    const fixture = await handoffFixture();
    fixture.finishTurn();
    fixture.hook("UserPromptSubmit");
    fixture.runtime._handlePermissionRequestForTest({
      sessionId: fixture.sessionId,
      payload: { tool_name: "Bash", tool_input: { command: "ls" } },
    });
    for (const key of "draft") fixture.runtime.writeToSession(fixture.sessionId, key);
    fixture.hook("Stop");
    await expectAskHeld(fixture);
  }, 20_000);

  test("a number that answers a permission request does not block the ask", async () => {
    const fixture = await handoffFixture();
    fixture.finishTurn();
    fixture.hook("UserPromptSubmit");
    fixture.runtime._handlePermissionRequestForTest({
      sessionId: fixture.sessionId,
      payload: { tool_name: "Bash", tool_input: { command: "ls" } },
    });
    fixture.runtime.notifyAgentHook(fixture.sessionId, "permission_prompt", "Notification", {
      session_id: "11111111-1111-1111-1111-111111111111",
      message: "Claude needs your permission",
    });
    fixture.runtime.writeToSession(fixture.sessionId, "1");
    fixture.hook("Stop");
    fixture.answer();
    const { operationId } = await fixture.start();
    await expect(fixture.operationFinished(operationId)).resolves.toMatchObject({ result: { summary: true } });
  }, 20_000);

  test("a subagent's Stop does not end the turn", async () => {
    const fixture = await handoffFixture();
    fixture.finishTurn();
    fixture.hook("UserPromptSubmit");
    fixture.hook("Stop", { agent_id: "sub-1" });
    await expectAskHeld(fixture);
  }, 20_000);

  test("refuses other profiles and tabs that cannot take part", async () => {
    const fixture = await handoffFixture();
    fixture.finishTurn();
    await expect(fixture.start({ sessionId: "src:shell" })).rejects.toThrow("agent CLI");
    await expect(fixture.start({ sessionId: "src:missing" })).rejects.toThrow("no longer exists");
    await expect(fixture.start({ target: { kind: "open-tab", sessionId: "src:claude" } })).rejects.toThrow(
      "another agent tab",
    );
    await expect(fixture.start({ sessionId: "src:codex" })).rejects.toThrow("hooks in Settings");
    fixture.sessionManager.sessions.delete(fixture.sessionId);
    await expect(fixture.start()).rejects.toThrow("not running");
    await expect(
      fixture.runtime.startAgentHandoff(
        { sessionId: "src:codex", mode: "snapshot", target: { kind: "files" }, idempotencyKey: "handoff-foreign" },
        "no-such-window",
      ),
    ).rejects.toThrow(/profile/i);
    const foreign = await handoffFixture({ workspace: { profileId: "work" } });
    await expect(
      foreign.runtime.startAgentHandoff(
        { sessionId: "src:codex", mode: "snapshot", target: { kind: "files" }, idempotencyKey: "handoff-foreign" },
        "win-default",
      ),
    ).rejects.toThrow(/profile/i);
    expect(fixture.texts()).toEqual([]);
  });

  test("the Primary of a live companion loop is not asked and not typed into, but can be saved", async () => {
    const fixture = await handoffFixture({ companion: "running" });
    fixture.finishTurn();
    await expect(fixture.runtime.getAgentHandoffOptions({ sessionId: fixture.sessionId })).resolves.toMatchObject({
      canAsk: false,
      askUnavailable: expect.stringContaining("companion"),
    });
    await expect(fixture.start()).rejects.toThrow("companion");
    await expect(fixture.runtime.getAgentHandoffOptions({ sessionId: "src:codex" })).resolves.toMatchObject({
      openTabs: [],
    });
    await expect(
      fixture.start({
        sessionId: "src:codex",
        mode: "snapshot",
        target: { kind: "open-tab", sessionId: fixture.sessionId },
      }),
    ).rejects.toThrow("companion");
    const { operationId } = await fixture.start({ mode: "snapshot" });
    await expect(fixture.operationFinished(operationId)).resolves.toMatchObject({ result: { summary: false } });
    expect(fixture.texts()).toEqual([]);
  });

  test("a finished companion loop no longer holds its Primary", async () => {
    const fixture = await handoffFixture({ companion: "stopped" });
    fixture.finishTurn();
    await expect(fixture.runtime.getAgentHandoffOptions({ sessionId: fixture.sessionId })).resolves.toMatchObject({
      canAsk: true,
      working: false,
      installed: ["claude", "codex", "copilot", "opencode", "gemini"],
    });
  });
});
