import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { createJiraCache } from "./jira/jira-cache.js";
import { captureLogCalls, logCallCapture } from "../../test/helpers/runtime-mocks.js";
import { registerRuntimeCleanup, tempPaths, createFixture, fixtures } from "../../test/helpers/runtime-harness.js";
import { makeTaskWorkspace, setTaskStateAfterInit } from "../../test/helpers/runtime-integration-harness.js";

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

describe("runtime integration", () => {
  async function createWorktreeFixture(execFileTextImpl?: ReturnType<typeof vi.fn>) {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-worktree-"));
    tempPaths.push(projectRoot);
    const fixture = await createFixture({
      execFileTextImpl,
      initialState: {
        activeProjectId: "frontend",
        projects: [
          {
            id: "frontend",
            name: "Frontend",
            icon: "FE",
            color: "#ffa424",
            kind: "terminal",
            cwd: projectRoot,
            activePanelId: "dev",
            panels: [{ id: "dev", title: "Dev", command: "", shell: true, startup: "manual" }],
          },
        ],
      },
    });
    fixtures.push(fixture);
    return { fixture, projectRoot };
  }

  // The dialog's own placeholder is `feature/my-branch`, and the backend used
  // to refuse every `/` — with the refusal never reaching the user.
  test("createWorktree accepts a slash in the branch name and folds it into the folder name", async () => {
    const { fixture, projectRoot } = await createWorktreeFixture();
    const calls = captureLogCalls();
    try {
      const payload = await fixture.runtime.createWorktree({ projectId: "frontend", name: "feature/my-branch" });

      const treePath = path.join(projectRoot, ".strideterm", "tree", "feature-my-branch");
      expect(fixture.execFileText).toHaveBeenCalledWith(
        "git",
        ["worktree", "add", treePath, "-b", "feature/my-branch"],
        { cwd: projectRoot },
      );
      expect(payload.appState.workspaces.find((w) => w.name === "Frontend / feature/my-branch")?.cwd).toBe(treePath);
      expect(calls).toContainEqual(
        expect.objectContaining({
          level: "info",
          message: "createWorktree: worktree created",
          meta: expect.objectContaining({ branch: "feature/my-branch", treePath }),
        }),
      );
    } finally {
      logCallCapture.current = null;
    }
  });

  test("a stale repository is rejected even when only one checkout remains", async () => {
    const { fixture, projectRoot } = await createWorktreeFixture();
    const input = { projectId: "frontend", name: "feature", rootPath: path.join(projectRoot, "old-repo") };
    expect(() => fixture.runtime.previewWorktreePath(input)).toThrow(/not part of this workspace/);
    await expect(fixture.runtime.createWorktree(input)).rejects.toThrow(/not part of this workspace/);
    expect(fixture.execFileText).not.toHaveBeenCalledWith(
      "git",
      expect.arrayContaining(["worktree", "add"]),
      expect.anything(),
    );
  });

  test("previewWorktreePath matches the created worktree path and folds branch slashes", async () => {
    const { fixture, projectRoot } = await createWorktreeFixture();
    expect(fixture.runtime.previewWorktreePath({ projectId: "frontend", name: "feature/my-branch" })).toBe(
      path.join(projectRoot, ".strideterm", "tree", "feature-my-branch"),
    );
    expect(fixture.runtime.previewWorktreePath({ projectId: "frontend", name: "" })).toBe(
      path.join(projectRoot, ".strideterm", "tree"),
    );
  });

  test("createWorktree refuses characters outside the branch-name set and logs the refusal", async () => {
    const { fixture } = await createWorktreeFixture();
    const calls = captureLogCalls();
    try {
      await expect(fixture.runtime.createWorktree({ projectId: "frontend", name: "oprava čtení" })).rejects.toThrow(
        /alphanumeric characters, dots, hyphens, slashes, or underscores/,
      );
      expect(
        fixture.execFileText.mock.calls.some(
          (call: unknown[]) => Array.isArray(call[1]) && (call[1] as unknown[])[0] === "worktree",
        ),
      ).toBe(false);
      expect(calls).toContainEqual(
        expect.objectContaining({
          level: "warn",
          message: "createWorktree: failed",
          meta: expect.objectContaining({ workspaceId: "frontend", name: "oprava čtení" }),
        }),
      );
    } finally {
      logCallCapture.current = null;
    }
  });

  // Process errors carry output in stderr, which the createWorktree path
  // must hand the renderer a real Error carrying git's stderr — and must NOT
  // borrow createTaskWorkspace's retry-against-existing-branch fallback.
  test("createWorktree turns a git failure into an Error with git's stderr, logs it, and adds no workspace", async () => {
    const execFileText = vi.fn(async (_cmd: string, args: string[]) => {
      if (Array.isArray(args) && args[0] === "worktree" && args[1] === "add") {
        throw {
          error: new Error("Command failed: git worktree add"),
          stdout: "",
          stderr: "fatal: a branch named 'feature-x' already exists\n",
        };
      }
      return { stdout: "", stderr: "" };
    });
    const { fixture } = await createWorktreeFixture(execFileText);
    const workspacesBefore = fixture.store.getState().workspaces.length;
    const calls = captureLogCalls();
    try {
      const error = await fixture.runtime.createWorktree({ projectId: "frontend", name: "feature-x" }).then(
        () => null,
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        "Failed to create git worktree: fatal: a branch named 'feature-x' already exists",
      );
      const worktreeAdds = execFileText.mock.calls.filter((c) => c[1][0] === "worktree" && c[1][1] === "add");
      expect(worktreeAdds).toHaveLength(1);
      expect(fixture.store.getState().workspaces).toHaveLength(workspacesBefore);
      expect(fixture.git.auditEntries).toHaveLength(1);
      expect(fixture.git.auditEntries[0]).toMatchObject({
        type: "create-worktree",
        success: false,
        durationMs: expect.any(Number),
        workspaceId: "frontend",
        extra: { rootPath: expect.any(String), branch: "feature-x" },
      });
      expect(calls).toContainEqual(
        expect.objectContaining({
          level: "warn",
          message: "createWorktree: failed",
          meta: expect.objectContaining({
            name: "feature-x",
            err: "Failed to create git worktree: fatal: a branch named 'feature-x' already exists",
          }),
        }),
      );
    } finally {
      logCallCapture.current = null;
    }
  });

  test("saveWorkspace spawns default-startup panels in the CALLER's workspace, not the global one", async () => {
    // A remote/mobile viewer (or a second desktop window) sits on its own
    // workspace while the global activeWorkspaceId points at whatever the
    // primary window has open. Adding a tab there used to call
    // ensureVisibleSession() with no argument, so the PTY was spawned in the
    // OTHER workspace and the new pane stayed black until the user switched
    // tabs (which routes through activateSession -> ensureSessionSafe).
    const rootA = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-save-a-"));
    const rootB = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-save-b-"));
    tempPaths.push(rootA, rootB);
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "ws-a",
        projects: [
          {
            id: "ws-a",
            name: "Desktop workspace",
            kind: "terminal",
            cwd: rootA,
            profileId: "default",
            activePanelId: "a1",
            panels: [{ id: "a1", title: "A1", command: "", shell: true, startup: "default" }],
          },
          {
            id: "ws-b",
            name: "Viewer workspace",
            kind: "terminal",
            cwd: rootB,
            profileId: "default",
            activePanelId: "b1",
            panels: [{ id: "b1", title: "B1", command: "", shell: true, startup: "default" }],
          },
        ],
        windowSlots: [
          {
            id: "win-b",
            profileId: "default",
            activeWorkspaceId: "ws-b",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: Date.now(),
          },
        ],
      },
    });
    fixtures.push(fixture);

    const wsB = fixture.runtime.getPayload().appState.workspaces.find((w) => w.id === "ws-b")!;
    await fixture.runtime.saveWorkspace(
      {
        ...wsB,
        activePanelId: "b2",
        panels: [...wsB.panels, { id: "b2", title: "B2", command: "", shell: true, startup: "default" }],
      },
      "win-b",
    );

    // The whole point: the newly added panel has a live session.
    expect(fixture.sessionManager.sessions.has("ws-b:b2")).toBe(true);
  });

  test("saveWorkspace falls back to the global workspace when no viewer is given", async () => {
    // Legacy / in-process callers pass no windowId; they must keep ensuring the
    // globally-active workspace exactly as before.
    const rootA = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-save-legacy-"));
    tempPaths.push(rootA);
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "ws-a",
        projects: [
          {
            id: "ws-a",
            name: "Only workspace",
            kind: "terminal",
            cwd: rootA,
            profileId: "default",
            activePanelId: "a1",
            panels: [{ id: "a1", title: "A1", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    const wsA = fixture.runtime.getPayload().appState.workspaces.find((w) => w.id === "ws-a")!;
    await fixture.runtime.saveWorkspace({
      ...wsA,
      activePanelId: "a2",
      panels: [...wsA.panels, { id: "a2", title: "A2", command: "", shell: true, startup: "default" }],
    });

    expect(fixture.sessionManager.sessions.has("ws-a:a2")).toBe(true);
  });

  test("createWorktree mirrors active workspace into the caller's window slot", async () => {
    // Guards the slot-mirroring fix for the UI-flicker bug: without this,
    // creating a worktree only writes global activeWorkspaceId, the
    // per-window slot stays on the parent workspace, and the frontend
    // selector (slot-first) keeps showing the old workspace as active.
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-worktree-slot-"));
    tempPaths.push(projectRoot);
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "frontend",
        projects: [
          {
            id: "frontend",
            name: "Frontend",
            kind: "terminal",
            cwd: projectRoot,
            profileId: "default",
            activePanelId: "dev",
            panels: [{ id: "dev", title: "Dev", command: "", shell: true, startup: "default" }],
          },
        ],
        windowSlots: [
          {
            id: "win-1",
            profileId: "default",
            activeWorkspaceId: "frontend",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: Date.now(),
          },
        ],
      },
    });
    fixtures.push(fixture);

    const payload = await fixture.runtime.createWorktree({ projectId: "frontend", name: "feature-slot" }, "win-1");

    const child = payload.appState.workspaces.find((p) => p.name === "Frontend / feature-slot");
    expect(child).toBeDefined();
    expect(payload.appState.activeProjectId).toBe(child!.id);
    expect(payload.appState.windowSlots?.find((s) => s.id === "win-1")?.activeWorkspaceId).toBe(child!.id);
  });

  test("createWorktree leaves window slot untouched when no windowId is given", async () => {
    // Legacy callers (and the few server paths that can't resolve a bound
    // window) must keep working — slot-aware mirroring is opt-in via the
    // windowId parameter, not a behavior change for global activation.
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-worktree-noslot-"));
    tempPaths.push(projectRoot);
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "frontend",
        projects: [
          {
            id: "frontend",
            name: "Frontend",
            kind: "terminal",
            cwd: projectRoot,
            profileId: "default",
            activePanelId: "dev",
            panels: [{ id: "dev", title: "Dev", command: "", shell: true, startup: "default" }],
          },
        ],
        windowSlots: [
          {
            id: "win-1",
            profileId: "default",
            activeWorkspaceId: "frontend",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: Date.now(),
          },
        ],
      },
    });
    fixtures.push(fixture);

    const payload = await fixture.runtime.createWorktree({ projectId: "frontend", name: "feature-noslot" });

    const child = payload.appState.workspaces.find((p) => p.name === "Frontend / feature-noslot");
    expect(child).toBeDefined();
    expect(payload.appState.activeProjectId).toBe(child!.id);
    // Slot was NOT updated — this matches the legacy behavior the bug
    // reproduces; the slot-aware fix opts into the new behavior via windowId.
    expect(payload.appState.windowSlots?.find((s) => s.id === "win-1")?.activeWorkspaceId).toBe("frontend");
  });

  test("discovers worktrees per active profile when parent cwd is shared", async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-shared-project-"));
    tempPaths.push(projectRoot);
    const worktreePath = path.join(projectRoot, ".strideterm", "tree", "feature-x");
    await fs.mkdir(worktreePath, { recursive: true });

    const fixture = await createFixture({
      initialState: {
        activeProfileId: "profile-b",
        activeProjectId: "shared-b",
        profiles: [
          {
            id: "default",
            name: "Default",
            lastActiveWorkspaceId: "duplicate-a",
            lastActiveSessionId: "duplicate-a:panel-a",
          },
          { id: "profile-b", name: "Profile B" },
        ],
        projects: [
          {
            id: "shared-default",
            name: "Shared",
            kind: "terminal",
            profileId: "default",
            cwd: projectRoot,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "shared-b",
            name: "Shared",
            kind: "terminal",
            profileId: "profile-b",
            cwd: projectRoot,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "existing-default-worktree",
            name: "Shared / feature-x",
            kind: "terminal",
            profileId: "default",
            cwd: worktreePath,
            notes: "Worktree of Shared",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    const matchingWorktrees = fixture.runtime
      .getPayload()
      .appState.workspaces.filter((project) => project.cwd === worktreePath);

    expect(matchingWorktrees.map((project) => project.profileId).sort()).toEqual(["default", "profile-b"]);
  });

  test("pruneOrphanedWorkspaces clears per-slot activeWorkspaceId using each slot's own profile", async () => {
    // Multi-window scenario: two profiles, each open in its own window. An
    // orphaned workspace lives in profile B. When pruneOrphans removes it,
    // every slot whose activeWorkspaceId pointed at the removed entry must
    // fall back to a sibling IN THAT SLOT'S PROFILE — not to whatever
    // windowSlots[0] happens to be (that's the bug; it would silently push
    // the wrong-profile workspace into profile B's window).
    const realRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-prune-real-"));
    tempPaths.push(realRoot);
    const orphanRoot = path.join(realRoot, "gone");
    // orphanRoot intentionally never created — that's what makes it an orphan.
    const realRootB = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-prune-real-b-"));
    tempPaths.push(realRootB);

    const fixture = await createFixture({
      initialState: {
        activeProjectId: "ws-b-orphan",
        profiles: [
          { id: "default", name: "Default" },
          { id: "profile-b", name: "Profile B" },
        ],
        projects: [
          {
            id: "ws-default-keep",
            name: "Default Keep",
            kind: "terminal",
            profileId: "default",
            cwd: realRoot,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "ws-b-orphan",
            name: "B Orphan",
            kind: "terminal",
            profileId: "profile-b",
            cwd: orphanRoot,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "ws-b-keep",
            name: "B Keep",
            kind: "terminal",
            profileId: "profile-b",
            cwd: realRootB,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
        windowSlots: [
          {
            id: "win-default",
            profileId: "default",
            activeWorkspaceId: "ws-default-keep",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 1000,
          },
          {
            id: "win-b",
            profileId: "profile-b",
            activeWorkspaceId: "ws-b-orphan",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 2000,
          },
        ],
      },
    });
    fixtures.push(fixture);

    const removed = await fixture.runtime.pruneOrphanedWorkspaces();
    expect(removed).toBe(1);

    const state = fixture.runtime.getPayload().appState;
    expect(state.workspaces.map((p) => p.id).sort()).toEqual(["ws-b-keep", "ws-default-keep"]);

    const slotDefault = state.windowSlots!.find((s) => s.id === "win-default")!;
    const slotB = state.windowSlots!.find((s) => s.id === "win-b")!;
    expect(slotDefault.activeWorkspaceId).toBe("ws-default-keep");
    // The buggy behavior would either leave this as the stale orphan id or
    // pick a workspace from windowSlots[0]'s profile (ws-default-keep), both
    // wrong. The fix must pick a sibling in profile-b.
    expect(slotB.activeWorkspaceId).toBe("ws-b-keep");
  });

  test("pruneOrphanedWorkspaces retains virtual Jira workspaces and their cached active tabs", async () => {
    const userDataPath = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-prune-jira-"));
    const profileId = "profile-jira";
    const inboxId = "jira-inbox-stable";
    const boardWorkspaceId = "jira-board-stable";
    const inboxCwd = path.join(userDataPath, "jira-inbox", profileId);
    const boardCwd = path.join(inboxCwd, "boards", "platform");
    const savedViewId = "saved-platform-view";

    const jiraCache = createJiraCache(path.join(userDataPath, "jira-cache.sqlite"));
    expect(
      jiraCache.saveView({
        profileId,
        workspaceId: inboxId,
        viewId: savedViewId,
        active: true,
        value: {
          viewId: savedViewId,
          kind: "board",
          connectionId: "jira-connection",
          boardId: 7,
          boardName: "Platform",
          title: "Platform",
          mode: "issues",
          sprintId: null,
          quickFilterIds: [],
          assignee: null,
          doneWithinDays: null,
          createdAt: 1,
          updatedAt: 1,
        },
      }),
    ).toBe(true);
    jiraCache.close();

    const fixture = await createFixture({
      dataDir: userDataPath,
      initialState: {
        profiles: [
          { id: "default", name: "Default" },
          { id: profileId, name: "Jira profile", lastActiveWorkspaceId: inboxId },
        ],
        activeWorkspaceId: inboxId,
        activeProfileId: profileId,
        workspaces: [
          {
            id: inboxId,
            name: "Jira",
            kind: "jira",
            profileId,
            cwd: inboxCwd,
            panels: [],
          },
          {
            id: boardWorkspaceId,
            name: "Platform",
            kind: "jira-board",
            profileId,
            cwd: boardCwd,
            parentWorkspaceId: inboxId,
            jiraBoard: {
              parentWorkspaceId: inboxId,
              connectionId: "jira-connection",
              boardId: "7",
              boardName: "Platform",
            },
            panels: [],
          },
        ],
        windowSlots: [
          {
            id: "window-jira",
            profileId,
            activeWorkspaceId: inboxId,
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 1000,
          },
        ],
      },
    });
    fixtures.push(fixture);

    await expect(fs.access(inboxCwd)).rejects.toThrow();
    await expect(fs.access(boardCwd)).rejects.toThrow();
    const before = fixture.runtime.getPayload();
    expect(before.jiraWorkspaceViews?.[inboxId]).toMatchObject({
      workspaceId: inboxId,
      profileId,
      activeViewId: savedViewId,
      views: [{ viewId: "issues" }, { viewId: savedViewId, title: "Platform" }],
    });

    const removed = await fixture.runtime.pruneOrphanedWorkspaces();

    expect(removed).toBe(0);
    const after = fixture.runtime.getPayload();
    expect(after.appState.workspaces.map((workspace) => workspace.id)).toEqual([inboxId, boardWorkspaceId]);
    expect(after.appState.windowSlots?.find((slot) => slot.id === "window-jira")?.activeWorkspaceId).toBe(inboxId);
    expect(after.jiraWorkspaceViews?.[inboxId]).toMatchObject({
      workspaceId: inboxId,
      profileId,
      activeViewId: savedViewId,
      views: [{ viewId: "issues" }, { viewId: savedViewId, title: "Platform" }],
    });
    expect(after.jiraWorkspaceViews?.[boardWorkspaceId]?.views.map((view) => view.viewId)).toEqual([
      "issues",
      `pinned-${boardWorkspaceId}`,
    ]);
    await expect(fs.access(inboxCwd)).rejects.toThrow();
    await expect(fs.access(boardCwd)).rejects.toThrow();
  });

  test("resolveGitConnection uses the workspace's own profile, not windowSlots[0]", async () => {
    // Two profiles each open in their own window, each owning their own
    // Azure/GitHub connection. Without the fix, getAllProviderConnections
    // filters by windowSlots[0]?.profileId, so a git operation in window B
    // (profile-b) looks up its workspace's connectionId in a list that only
    // contains profile-default's connections — finds nothing — and falls
    // back to "no connection" / system git credentials, silently breaking
    // authenticated git ops in the non-primary window.
    const realRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-provider-resolve-"));
    tempPaths.push(realRoot);

    const fixture = await createFixture({
      initialState: {
        activeProjectId: "ws-b",
        profiles: [
          { id: "default", name: "Default" },
          { id: "profile-b", name: "Profile B" },
        ],
        settings: {
          integrations: {
            azureDevops: {
              enabled: true,
              reviewRoot: realRoot,
              defaultPollSeconds: 120,
              connections: [
                {
                  id: "azure-default",
                  enabled: true,
                  orgUrl: "https://dev.azure.com/acme",
                  tokenRef: "cred:azure-default",
                  profileId: "default",
                },
              ],
            },
            github: {
              enabled: true,
              reviewRoot: realRoot,
              defaultPollSeconds: 120,
              connections: [
                {
                  id: "github-b",
                  enabled: true,
                  hostUrl: "https://github.com",
                  tokenRef: "cred:github-b",
                  profileId: "profile-b",
                },
              ],
            },
          },
        },
        projects: [
          {
            id: "ws-default",
            name: "Default Repo",
            kind: "terminal",
            profileId: "default",
            cwd: realRoot,
            connectionId: "azure-default",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "ws-b",
            name: "B Repo",
            kind: "terminal",
            profileId: "profile-b",
            cwd: realRoot,
            connectionId: "github-b",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
        windowSlots: [
          {
            id: "win-default",
            profileId: "default",
            activeWorkspaceId: "ws-default",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 1000,
          },
          {
            id: "win-b",
            profileId: "profile-b",
            activeWorkspaceId: "ws-b",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 2000,
          },
        ],
      },
    });
    fixtures.push(fixture);

    // Clear any actions captured during init (refreshGit etc).
    fixture.git.actions.length = 0;

    await fixture.runtime.gitFetch({ workspaceId: "ws-b" });
    await vi.waitFor(() => expect(fixture.git.actions.some((a: { kind: string }) => a.kind === "fetch")).toBe(true));

    const action = fixture.git.actions.find((a: { kind: string }) => a.kind === "fetch");
    expect(action).toBeDefined();
    // The bug: action.connection would be null because resolveGitConnection
    // filters by windowSlots[0] = "default" and never finds "github-b".
    expect(action.connection).not.toBeNull();
    expect(action.connection.id).toBe("github-b");
  });

  test("payload.git.connections includes connections from every open profile", async () => {
    // The renderer (any window) receives the same payload. The connections
    // list must include every open profile's connections so each window can
    // surface its own profile's connections in the UI. Filtering this list
    // by windowSlots[0]?.profileId hides connections in non-primary windows.
    const realRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-provider-payload-"));
    tempPaths.push(realRoot);

    const fixture = await createFixture({
      initialState: {
        profiles: [
          { id: "default", name: "Default" },
          { id: "profile-b", name: "Profile B" },
        ],
        settings: {
          integrations: {
            azureDevops: {
              enabled: true,
              reviewRoot: realRoot,
              defaultPollSeconds: 120,
              connections: [
                {
                  id: "azure-default",
                  enabled: true,
                  orgUrl: "https://dev.azure.com/acme",
                  tokenRef: "cred:azure-default",
                  profileId: "default",
                },
                {
                  id: "azure-b",
                  enabled: true,
                  orgUrl: "https://dev.azure.com/beta",
                  tokenRef: "cred:azure-b",
                  profileId: "profile-b",
                },
              ],
            },
          },
        },
        windowSlots: [
          {
            id: "win-default",
            profileId: "default",
            activeWorkspaceId: "",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 1000,
          },
          {
            id: "win-b",
            profileId: "profile-b",
            activeWorkspaceId: "",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 2000,
          },
        ],
      },
    });
    fixtures.push(fixture);

    const payload = fixture.runtime.getPayload();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const connections = (payload.git as any).connections as Array<{ id: string; profileId?: string }>;
    expect(connections.map((c) => c.id).sort()).toEqual(["azure-b", "azure-default"]);
    // profileId must be exposed so the renderer can filter by the window's
    // own profile when populating the connection picker.
    const byId = new Map(connections.map((c) => [c.id, c]));
    expect(byId.get("azure-default")?.profileId).toBe("default");
    expect(byId.get("azure-b")?.profileId).toBe("profile-b");
  });

  test("syncWorktrees removal rewires each slot to a sibling in the slot's own profile", async () => {
    // When a worktree disappears from disk, syncWorktrees removes its
    // workspace entries from every profile that had one. The fix must
    // re-point each window's slot.activeWorkspaceId at a sibling in
    // THAT slot's profile — not at a workspace from windowSlots[0]'s
    // profile (which would silently swap the wrong workspace into the
    // other window's pane).
    const parentRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-syncwt-prune-"));
    tempPaths.push(parentRoot);
    // Worktree dir intentionally never created on disk → triggers removal path.
    const missingWorktreePath = path.join(parentRoot, ".strideterm", "tree", "gone");

    const fixture = await createFixture({
      initialState: {
        activeProjectId: "parent-default",
        profiles: [
          { id: "default", name: "Default" },
          { id: "profile-b", name: "Profile B" },
        ],
        projects: [
          {
            id: "parent-default",
            name: "Shared",
            kind: "terminal",
            profileId: "default",
            cwd: parentRoot,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "parent-b",
            name: "Shared",
            kind: "terminal",
            profileId: "profile-b",
            cwd: parentRoot,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "wt-default",
            name: "Shared / gone",
            kind: "terminal",
            profileId: "default",
            cwd: missingWorktreePath,
            notes: "Worktree of Shared",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "wt-b",
            name: "Shared / gone",
            kind: "terminal",
            profileId: "profile-b",
            cwd: missingWorktreePath,
            notes: "Worktree of Shared",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
        windowSlots: [
          {
            id: "win-default",
            profileId: "default",
            activeWorkspaceId: "wt-default",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 1000,
          },
          {
            id: "win-b",
            profileId: "profile-b",
            activeWorkspaceId: "wt-b",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 2000,
          },
        ],
      },
    });
    fixtures.push(fixture);

    // createFixture's runtime init calls syncWorktrees, which detects both
    // worktrees as missing on disk and removes them.
    const state = fixture.runtime.getPayload().appState;
    expect(state.workspaces.map((p) => p.id).sort()).toEqual(["parent-b", "parent-default"]);

    const slotDefault = state.windowSlots!.find((s) => s.id === "win-default")!;
    const slotB = state.windowSlots!.find((s) => s.id === "win-b")!;
    expect(slotDefault.activeWorkspaceId).toBe("parent-default");
    expect(slotB.activeWorkspaceId).toBe("parent-b");
  });

  test("activateWorkspaceInWindow refuses cross-profile activation", async () => {
    // A remote client bound to profile B (or a stale UI request) must not
    // be able to point window-B's slot at a workspace that lives in
    // profile A. The runtime previously logged this as "crossProfile" but
    // honoured the request, silently swapping the user out of their
    // profile. The guard makes the misuse an explicit error.
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "ws-a",
        profiles: [
          { id: "default", name: "Default" },
          { id: "profile-b", name: "Profile B" },
        ],
        projects: [
          {
            id: "ws-a",
            name: "A",
            kind: "terminal",
            profileId: "default",
            cwd: "/tmp/a",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "ws-b",
            name: "B",
            kind: "terminal",
            profileId: "profile-b",
            cwd: "/tmp/b",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
        windowSlots: [
          {
            id: "win-b",
            profileId: "profile-b",
            activeWorkspaceId: "ws-b",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 1000,
          },
        ],
      },
    });
    fixtures.push(fixture);

    await expect(fixture.runtime.activateWorkspaceInWindow("ws-a", "win-b")).rejects.toThrow(
      /does not belong to window win-b's profile/i,
    );

    const slot = fixture.runtime.getPayload().appState.windowSlots!.find((s) => s.id === "win-b")!;
    expect(slot.activeWorkspaceId).toBe("ws-b"); // unchanged
  });

  test("setGridCell REFUSES placing a cross-profile workspace into another profile's grid", async () => {
    // Crafted/stale remote payload places `workspaceId` from profile A
    // into the grid resolved for profile B. The grid then renders cards
    // with cwds from the wrong profile in the user's window.
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "ws-b",
        profiles: [
          { id: "default", name: "Default" },
          { id: "profile-b", name: "Profile B" },
        ],
        projects: [
          {
            id: "ws-a",
            name: "A",
            kind: "terminal",
            profileId: "default",
            cwd: "/tmp/a",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "ws-b",
            name: "B",
            kind: "terminal",
            profileId: "profile-b",
            cwd: "/tmp/b",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
        windowSlots: [
          {
            id: "win-b",
            profileId: "profile-b",
            activeWorkspaceId: "ws-b",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 1000,
          },
        ],
      },
    });
    fixtures.push(fixture);

    // Enable a grid first (otherwise setGridCell is a no-op anyway).
    await fixture.runtime.enableWorkspaceGrid("cols", ["ws-b", null], "win-b");

    await expect(fixture.runtime.setGridCell(0, "ws-a", "win-b")).rejects.toThrow(/Cross-profile refused/i);
  });

  test("reorderWorkspaces preserves workspaces in other profiles when caller is profile-scoped", async () => {
    // A profile-scoped frontend / mobile client sends only its profile's
    // workspace IDs. Old behavior replaced the entire array with that
    // list — silently dropping every workspace in OTHER profiles. Fix:
    // reorder within caller's profile, preserve others in place.
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "ws-b1",
        profiles: [
          { id: "default", name: "Default" },
          { id: "profile-b", name: "Profile B" },
        ],
        projects: [
          {
            id: "ws-default-1",
            name: "D1",
            kind: "terminal",
            profileId: "default",
            cwd: "/tmp/d1",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "ws-b1",
            name: "B1",
            kind: "terminal",
            profileId: "profile-b",
            cwd: "/tmp/b1",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "ws-b2",
            name: "B2",
            kind: "terminal",
            profileId: "profile-b",
            cwd: "/tmp/b2",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "ws-default-2",
            name: "D2",
            kind: "terminal",
            profileId: "default",
            cwd: "/tmp/d2",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
        windowSlots: [
          {
            id: "win-b",
            profileId: "profile-b",
            activeWorkspaceId: "ws-b1",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 1000,
          },
        ],
      },
    });
    fixtures.push(fixture);

    // Profile-b client sends only profile-b IDs in swapped order.
    await fixture.runtime.reorderWorkspaces(["ws-b2", "ws-b1"], "win-b");

    const ids = fixture.runtime.getPayload().appState.workspaces.map((p) => p.id);
    // Profile-default workspaces remain in their original positions; only
    // profile-b workspaces are reordered (swapped) within their slots.
    expect(ids).toEqual(["ws-default-1", "ws-b2", "ws-b1", "ws-default-2"]);
  });

  test("createWorktree REFUSES when the parent workspace lives in another profile (no on-disk side effect)", async () => {
    // Remote/mobile client bound to profile B asks to create a worktree
    // under a profile-A parent. Previously only the slot mirror was
    // skipped — the worktree still got created on disk and as a workspace
    // entry in profile A. That's a cross-profile write the caller had no
    // business doing. The fix refuses at entry.
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-wt-refuse-"));
    tempPaths.push(projectRoot);
    const fixture = await createFixture({
      initialState: {
        activeProjectId: "ws-a",
        profiles: [
          { id: "default", name: "Default" },
          { id: "profile-b", name: "Profile B" },
        ],
        projects: [
          {
            id: "ws-a",
            name: "A",
            kind: "terminal",
            profileId: "default",
            cwd: projectRoot,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "ws-b",
            name: "B",
            kind: "terminal",
            profileId: "profile-b",
            cwd: "/tmp/some-other-b",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
        windowSlots: [
          {
            id: "win-b",
            profileId: "profile-b",
            activeWorkspaceId: "ws-b",
            activeSessionId: "",
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            lastFocusedAt: 1000,
          },
        ],
      },
    });
    fixtures.push(fixture);

    await expect(fixture.runtime.createWorktree({ projectId: "ws-a", name: "feat-noop" }, "win-b")).rejects.toThrow(
      /Cross-profile refused/i,
    );
    expect(() => fixture.runtime.previewWorktreePath({ projectId: "ws-a", name: "feat-noop" }, "win-b")).toThrow(
      /Cross-profile refused/i,
    );

    // No worktree workspace was inserted, no git command was issued.
    const wsAfter = fixture.runtime
      .getPayload()
      .appState.workspaces.map((p) => p.id)
      .sort();
    expect(wsAfter).toEqual(["ws-a", "ws-b"]);
    expect(
      fixture.execFileText.mock.calls.some(
        (call: unknown[]) => Array.isArray(call[1]) && (call[1] as unknown[])[0] === "worktree",
      ),
    ).toBe(false);
  });

  test("discovers worktrees for every profile sharing the parent cwd, regardless of which window is focused", async () => {
    // Profiles are independent observers of the filesystem: when two profiles
    // each have a workspace pointing at the same repo, a worktree that exists
    // on disk should surface in BOTH profiles' sidebars, not just the one in
    // windowSlots[0]'s profile. This is the symmetric case that the original
    // "active-profile-wins" logic in syncWorktreesImpl quietly broke — the
    // non-active profile silently lost its worktree entries on every sync.
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-shared-symmetric-"));
    tempPaths.push(projectRoot);
    const worktreePath = path.join(projectRoot, ".strideterm", "tree", "feature-y");
    await fs.mkdir(worktreePath, { recursive: true });

    const fixture = await createFixture({
      initialState: {
        // Active profile is "default"; without the fix, "profile-b" never
        // discovers its worktree because parentByTreeDir is overridden by
        // the active-profile parent.
        activeProfileId: "default",
        activeProjectId: "parent-default",
        profiles: [
          { id: "default", name: "Default" },
          { id: "profile-b", name: "Profile B" },
        ],
        projects: [
          {
            id: "parent-default",
            name: "Shared",
            kind: "terminal",
            profileId: "default",
            cwd: projectRoot,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "parent-b",
            name: "Shared",
            kind: "terminal",
            profileId: "profile-b",
            cwd: projectRoot,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    const matchingWorktrees = fixture.runtime
      .getPayload()
      .appState.workspaces.filter((project) => project.cwd === worktreePath);

    expect(matchingWorktrees.map((project) => project.profileId).sort()).toEqual(["default", "profile-b"]);
  });

  test("syncWorktrees does not add 'Worktree of' entry when task workspace already claims the directory", async () => {
    // When a task agent workspace exists at a .strideterm/tree/<branch> path,
    // syncWorktrees must not create a duplicate plain "Worktree of" entry for
    // the same directory.
    const parentRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-syncwt-taskdedup-"));
    tempPaths.push(parentRoot);
    const treePath = path.join(parentRoot, ".strideterm", "tree", "task-branch");
    await fs.mkdir(treePath, { recursive: true });

    const fixture = await createFixture({
      initialState: {
        activeProjectId: "parent",
        projects: [
          {
            id: "parent",
            name: "MyProject",
            kind: "terminal",
            cwd: parentRoot,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "task-ws",
            name: "MyProject / task-branch",
            kind: "task",
            cwd: treePath,
            task: { taskId: "task-ws", parentWorkspaceId: "parent" },
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    const allProjects = fixture.runtime.getPayload().appState.workspaces;
    // No plain "Worktree of" duplicate should exist at the task workspace directory
    const duplicates = allProjects.filter((p) => p.cwd === treePath && (p.notes || "").startsWith("Worktree of"));
    expect(duplicates).toHaveLength(0);
    // The task workspace itself must still be present
    expect(allProjects.find((p) => p.id === "task-ws")).toBeDefined();
  });

  test("createTaskWorkspace removes pre-existing 'Worktree of' entry at the same worktree directory", async () => {
    // When syncWorktrees creates a "Worktree of" entry before the task workspace
    // is registered (race condition), createTaskWorkspace must clean it up.
    const parentRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-task-cleanup-"));
    tempPaths.push(parentRoot);
    const treePath = path.join(parentRoot, ".strideterm", "tree", "task-branch");
    await fs.mkdir(treePath, { recursive: true });

    const fixture = await createFixture({
      initialState: {
        activeProjectId: "parent",
        projects: [
          {
            id: "parent",
            name: "MyProject",
            kind: "terminal",
            cwd: parentRoot,
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
          {
            id: "plain-wt",
            name: "MyProject / task-branch",
            kind: "terminal",
            cwd: treePath,
            notes: "Worktree of MyProject",
            activePanelId: "shell",
            panels: [{ id: "shell", title: "Shell", command: "", shell: true, startup: "default" }],
          },
        ],
      },
    });
    fixtures.push(fixture);

    // The plain "Worktree of" entry is present before the task workspace is created
    expect(fixture.runtime.getPayload().appState.workspaces.find((p) => p.id === "plain-wt")).toBeDefined();

    await fixture.runtime.createTaskWorkspace({
      cwd: parentRoot,
      useWorktree: true,
      worktreeBranch: "task-branch",
      parentWorkspaceId: "parent",
      description: "Test task",
      activate: false,
    });

    const after = fixture.runtime.getPayload().appState.workspaces;
    // The plain "Worktree of" duplicate must be gone
    expect(after.find((p) => p.id === "plain-wt")).toBeUndefined();
    // A task workspace at the same cwd must exist
    expect(after.find((p) => p.kind === "task" && p.cwd === treePath)).toBeDefined();
  });

  test("createTaskWorkspace refuses when an active running task exists at the same cwd", async () => {
    const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-cwd-running-"));
    tempPaths.push(sharedCwd);

    const fixture = await createFixture({
      initialState: {
        workspaces: [makeTaskWorkspace("task-a", "Active task", sharedCwd, "running")],
      },
    });
    fixtures.push(fixture);
    await setTaskStateAfterInit(fixture, "task-a", "running");

    await expect(
      fixture.runtime.createTaskWorkspace({
        cwd: sharedCwd,
        description: "second task",
        activate: false,
      }),
    ).rejects.toThrow(/Another task agent .* is currently running/i);

    // State must NOT contain a second task workspace.
    const tasks = fixture.runtime.getPayload().appState.workspaces!.filter((w) => w.kind === "task");
    expect(tasks).toHaveLength(1);
    expect(tasks[0].id).toBe("task-a");
  });

  test.each(["evaluating", "judge-evaluating", "refreshing"] as const)(
    "createTaskWorkspace refuses when a task in '%s' state exists at the same cwd",
    async (taskState) => {
      const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), `strideterm-cwd-${taskState}-`));
      tempPaths.push(sharedCwd);

      const fixture = await createFixture({
        initialState: {
          workspaces: [makeTaskWorkspace("task-a", "Active task", sharedCwd, taskState)],
        },
      });
      fixtures.push(fixture);
      // Re-arm the active state — reconcileOnStartup forced it to "paused".
      await setTaskStateAfterInit(fixture, "task-a", taskState);

      await expect(
        fixture.runtime.createTaskWorkspace({
          cwd: sharedCwd,
          description: "second task",
          activate: false,
        }),
      ).rejects.toThrow(/currently running/i);
    },
  );

  test.each(["paused", "completed", "failed", "idle"] as const)(
    "createTaskWorkspace allows a second task when the existing one is '%s' (inert state)",
    async (taskState) => {
      // Inert states (paused/completed/failed/idle) don't write the worktree,
      // so a second task workspace can coexist. The user might be parking an
      // old run while starting a new one over the same dir — that's fine.
      const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), `strideterm-cwd-${taskState}-`));
      tempPaths.push(sharedCwd);

      const fixture = await createFixture({
        initialState: {
          workspaces: [makeTaskWorkspace("task-a", "Old task", sharedCwd, taskState)],
        },
      });
      fixtures.push(fixture);

      const result = await fixture.runtime.createTaskWorkspace({
        cwd: sharedCwd,
        description: "second task",
        activate: false,
      });

      expect(result?.workspaceId).toBeTruthy();
      // Both task workspaces should now exist at the same cwd.
      const tasks = fixture.runtime
        .getPayload()
        .appState.workspaces!.filter((w) => w.kind === "task" && w.cwd === sharedCwd);
      expect(tasks).toHaveLength(2);
      // cwdWarning is preserved as empty string for API stability — callers
      // should not see a stale "warning" payload now that conflicts throw.
      expect(result?.cwdWarning).toBe("");
    },
  );

  test("createTaskWorkspace refuses while a delete is still finishing cleanup at the same cwd", async () => {
    // Reproduces the user-reported race: delete a task workspace, then immediately
    // create another one over the same directory. Before the guard, the user could
    // end up with two task workspaces fighting over the worktree, or the second
    // one stuck because the first hadn't released its files yet.
    //
    // The trick: deleteWorkspace runs synchronously up to its first `await`
    // (cleanupTaskFiles). By then pendingTaskWorkspaceDeletions has the cwd, so
    // a synchronous create attempt that follows must see the pending flag and
    // bail out with a "still finishing cleanup" message.
    const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-cwd-pending-"));
    tempPaths.push(sharedCwd);

    const fixture = await createFixture({
      initialState: {
        workspaces: [makeTaskWorkspace("task-a", "Old task", sharedCwd, "paused")],
      },
    });
    fixtures.push(fixture);

    // Kick off delete without awaiting — synchronously populates the pending set.
    const deletePromise = fixture.runtime.deleteWorkspace("task-a");

    // Immediate same-cwd create must hit the pending-delete guard.
    await expect(
      fixture.runtime.createTaskWorkspace({
        cwd: sharedCwd,
        description: "second task",
        activate: false,
      }),
    ).rejects.toThrow(/still finishing cleanup/i);

    // Let the delete settle before the fixture afterEach runs.
    await deletePromise;
  });

  test("after deleteWorkspace completes, createTaskWorkspace at the same cwd succeeds", async () => {
    // The pending-delete guard must release when cleanup finishes, otherwise the
    // cwd would be locked until app restart — exactly the symptom the user
    // reported. This test pairs with the race test above: same setup, but we
    // wait for the delete to complete before creating.
    const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-cwd-released-"));
    tempPaths.push(sharedCwd);

    const fixture = await createFixture({
      initialState: {
        workspaces: [makeTaskWorkspace("task-a", "Old task", sharedCwd, "paused")],
      },
    });
    fixtures.push(fixture);

    await fixture.runtime.deleteWorkspace("task-a");

    // Old workspace must be gone from state — the resilience fix guarantees
    // state.mutate ran even if any cleanup step threw.
    const afterDelete = fixture.runtime.getPayload().appState.workspaces!;
    expect(afterDelete.find((w) => w.id === "task-a")).toBeUndefined();

    // New task at the same cwd should now succeed.
    const result = await fixture.runtime.createTaskWorkspace({
      cwd: sharedCwd,
      description: "fresh task",
      activate: false,
    });
    expect(result?.workspaceId).toBeTruthy();
    expect(result?.workspaceId).not.toBe("task-a");
  });

  test("error message names the conflicting task workspace so the user knows what to stop", async () => {
    // UX assertion — the message must include the workspace name so the user
    // can find it in the sidebar. Before the change, the warning was the only
    // signal and got dropped by the dialog; now it's a thrown error that
    // surfaces in the dialog's inline error banner.
    const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-cwd-name-"));
    tempPaths.push(sharedCwd);

    const fixture = await createFixture({
      initialState: {
        workspaces: [makeTaskWorkspace("task-a", "Refactor login flow", sharedCwd, "running")],
      },
    });
    fixtures.push(fixture);
    await setTaskStateAfterInit(fixture, "task-a", "running");

    await expect(
      fixture.runtime.createTaskWorkspace({
        cwd: sharedCwd,
        description: "second task",
        activate: false,
      }),
    ).rejects.toThrow(/Refactor login flow/);
  });

  // ── Attached companion loop: deleting/closing its Primary ──────────────
  // An active loop refuses the delete outright. An INACTIVE one is legitimately
  // deletable, but used to be left with a dangling binding and no marker: the
  // Dashboard still offered Continue, which flipped the badge to running and
  // then injected into a session that no longer existed (fire-and-forget, so the
  // only trace was a log line).

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function makeSourceWorkspace(id: string, cwd: string): any {
    return {
      id,
      name: "Live conversation",
      kind: "manual",
      cwd,
      activePanelId: "panel-primary",
      panels: [
        { id: "panel-primary", title: "Claude", command: "claude", shell: true, startup: "default" },
        { id: "panel-other", title: "Shell", command: "bash", shell: true, startup: "none" },
      ],
      task: null,
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function makeAttachedTaskWorkspace(id: string, cwd: string, sourceId: string, state: string): any {
    return {
      id,
      name: "Reviewer companion",
      kind: "task",
      cwd,
      activePanelId: "panel-dashboard",
      panels: [
        { id: "panel-dashboard", title: "Dashboard", command: "__task-dashboard__", startup: "none" },
        { id: "panel-companion", title: "Reviewer", command: "codex", shell: true, startup: "default" },
      ],
      task: {
        taskId: `${id}-tid`,
        state,
        mode: "attached",
        workerWorkspaceId: sourceId,
        workerPanelId: "panel-primary",
        judgePanelId: "panel-companion",
        companionRole: "reviewer",
        currentRound: 1,
        description: "",
      },
    };
  }

  test("deleting a finished companion task's Primary workspace flags it as primaryMissing", async () => {
    const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-companion-del-"));
    tempPaths.push(sharedCwd);

    const fixture = await createFixture({
      initialState: {
        workspaces: [
          makeSourceWorkspace("ws-source", sharedCwd),
          // "completed" is a RETURN state: the Primary tab has gone back to
          // its own workspace, so the source is deletable again.
          makeAttachedTaskWorkspace("task-companion", sharedCwd, "ws-source", "completed"),
        ],
      },
    });
    fixtures.push(fixture);

    await fixture.runtime.deleteWorkspace("ws-source");

    const after = fixture.runtime.getPayload().appState.workspaces!;
    expect(after.find((w) => w.id === "ws-source")).toBeUndefined();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const companion = after.find((w) => w.id === "task-companion") as any;
    expect(companion.task.primaryMissing).toBe(true);
  });

  test("a companion loop that still hosts the Primary refuses the delete instead of being flagged", async () => {
    const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-companion-active-"));
    tempPaths.push(sharedCwd);

    const fixture = await createFixture({
      initialState: {
        workspaces: [
          makeSourceWorkspace("ws-source", sharedCwd),
          makeAttachedTaskWorkspace("task-companion", sharedCwd, "ws-source", "running"),
        ],
      },
    });
    fixtures.push(fixture);
    await setTaskStateAfterInit(fixture, "task-companion", "running");

    await expect(fixture.runtime.deleteWorkspace("ws-source")).rejects.toThrow(
      /Primary conversation is currently shown in the Reviewer loop/,
    );

    const after = fixture.runtime.getPayload().appState.workspaces!;
    expect(after.find((w) => w.id === "ws-source")).toBeDefined();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const companion = after.find((w) => w.id === "task-companion") as any;
    expect(companion.task.primaryMissing).toBeFalsy();
  });

  test("closing just the Primary TAB flags a finished companion task too", async () => {
    const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-companion-tab-"));
    tempPaths.push(sharedCwd);

    const fixture = await createFixture({
      initialState: {
        workspaces: [
          makeSourceWorkspace("ws-source", sharedCwd),
          makeAttachedTaskWorkspace("task-companion", sharedCwd, "ws-source", "failed"),
        ],
      },
    });
    fixtures.push(fixture);

    // Save the source workspace back with the Primary panel removed.
    const source = fixture.runtime.getPayload().appState.workspaces!.find((w) => w.id === "ws-source")!;
    await fixture.runtime.saveWorkspace({
      ...source,
      panels: source.panels.filter((p: { id: string }) => p.id !== "panel-primary"),
      activePanelId: "panel-other",
    });

    const after = fixture.runtime.getPayload().appState.workspaces!;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const companion = after.find((w) => w.id === "task-companion") as any;
    expect(companion.task.primaryMissing).toBe(true);
  });

  test("an awaiting-user companion loop still hosts the Primary, so the source tab cannot be closed", async () => {
    const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-companion-tab-await-"));
    tempPaths.push(sharedCwd);

    const fixture = await createFixture({
      initialState: {
        workspaces: [
          makeSourceWorkspace("ws-source", sharedCwd),
          makeAttachedTaskWorkspace("task-companion", sharedCwd, "ws-source", "awaiting-user"),
        ],
      },
    });
    fixtures.push(fixture);

    const source = fixture.runtime.getPayload().appState.workspaces!.find((w) => w.id === "ws-source")!;
    await expect(
      fixture.runtime.saveWorkspace({
        ...source,
        panels: source.panels.filter((p: { id: string }) => p.id !== "panel-primary"),
        activePanelId: "panel-other",
      }),
    ).rejects.toThrow(/Primary conversation is currently shown in the Reviewer loop/);

    const after = fixture.runtime.getPayload().appState.workspaces!.find((w) => w.id === "ws-source")!;
    expect(after.panels.some((p: { id: string }) => p.id === "panel-primary")).toBe(true);
  });

  test("removing an unrelated tab leaves the companion task alone", async () => {
    const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-companion-tab2-"));
    tempPaths.push(sharedCwd);

    const fixture = await createFixture({
      initialState: {
        workspaces: [
          makeSourceWorkspace("ws-source", sharedCwd),
          makeAttachedTaskWorkspace("task-companion", sharedCwd, "ws-source", "paused"),
        ],
      },
    });
    fixtures.push(fixture);

    const source = fixture.runtime.getPayload().appState.workspaces!.find((w) => w.id === "ws-source")!;
    await fixture.runtime.saveWorkspace({
      ...source,
      panels: source.panels.filter((p: { id: string }) => p.id !== "panel-other"),
    });

    const after = fixture.runtime.getPayload().appState.workspaces!;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const companion = after.find((w) => w.id === "task-companion") as any;
    expect(companion.task.primaryMissing).toBeFalsy();
  });

  test("deleteWorkspace clears state even when the task workspace is missing taskId", async () => {
    // Resilience: a task workspace persisted without task.taskId (corrupt state,
    // backward-compat record, or partial migration) used to be reachable by the
    // pre-cleanup code path. The hardened deleteWorkspace must still remove it
    // from state.workspaces, not get stuck because of the unusual shape.
    const sharedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-cwd-orphan-"));
    tempPaths.push(sharedCwd);

    const fixture = await createFixture({
      initialState: {
        workspaces: [
          {
            id: "task-orphan",
            name: "Orphan task",
            kind: "task",
            cwd: sharedCwd,
            activePanelId: "worker",
            panels: [{ id: "worker", title: "Worker", command: "claude", shell: true, startup: "default" }],
            // Note: task object present but no taskId — the cleanup branch is
            // gated on `task.taskId && cwd`, so cleanup is skipped entirely.
            task: { state: "idle", workerPanelId: "worker", judgePanelId: "worker", currentRound: 0 },
          },
        ],
      },
    });
    fixtures.push(fixture);

    await fixture.runtime.deleteWorkspace("task-orphan");

    const after = fixture.runtime.getPayload().appState.workspaces!;
    expect(after.find((w) => w.id === "task-orphan")).toBeUndefined();

    // And the cwd must NOT be permanently locked — a new create succeeds.
    const result = await fixture.runtime.createTaskWorkspace({
      cwd: sharedCwd,
      description: "fresh task",
      activate: false,
    });
    expect(result?.workspaceId).toBeTruthy();
  });
});
