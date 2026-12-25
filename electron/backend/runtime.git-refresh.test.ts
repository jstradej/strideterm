import { watch } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import {
  registerRuntimeCleanup,
  makeProfileSwitchState,
  createFixture,
  fixtures,
  tempPaths,
} from "../../test/helpers/runtime-harness.js";

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return { ...original, watch: vi.fn(original.watch) };
});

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

/* eslint-disable @typescript-eslint/no-explicit-any */

describe("Git interest owner union", () => {
  test("a rootless cold interest targets only the selected root for each workspace", async () => {
    const initial = makeProfileSwitchState() as unknown as {
      projects: Record<string, unknown>[];
      windowSlots: Record<string, unknown>[];
    };
    initial.projects = [
      {
        ...initial.projects[0],
        id: "ws-a1",
        cwd: "/tmp/a1",
        activeRootPath: "/tmp/a1-secondary",
        gitRoots: ["/tmp/a1-primary", "/tmp/a1-secondary"],
      },
      {
        ...initial.projects[0],
        id: "ws-a2",
        cwd: "/tmp/a2-primary",
        activeRootPath: "",
        gitRoots: ["/tmp/a2-primary", "/tmp/a2-secondary"],
      },
    ];
    initial.windowSlots = [
      { ...initial.windowSlots[0], id: "win-a1", profileId: "profile-a", activeWorkspaceId: "ws-a1" },
      { ...initial.windowSlots[0], id: "win-a2", profileId: "profile-a", activeWorkspaceId: "ws-a2" },
    ];
    const fixture = await createFixture({ initialState: initial });
    fixtures.push(fixture);
    fixture.runtime.setGitInterest("cold-a1", "ws-a1", "", "detail", true, "win-a1", 1);
    fixture.runtime.setGitInterest("cold-a2", "ws-a2", "", "detail", true, "win-a2", 1);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const targets = fixture.git.interestedWorkspaces as Array<{ id: string; cwd: string; gitRoots?: string[] }>;
    expect(targets.find((workspace) => workspace.id === "ws-a1")).toMatchObject({
      cwd: "/tmp/a1-secondary",
      gitRoots: ["/tmp/a1-secondary"],
    });
    expect(targets.find((workspace) => workspace.id === "ws-a2")).toMatchObject({
      cwd: "/tmp/a2-primary",
      gitRoots: ["/tmp/a2-primary"],
    });
  });

  test("generation history is bounded while recent stale updates remain rejected", async () => {
    const initial = makeProfileSwitchState() as unknown as {
      projects: Record<string, unknown>[];
      windowSlots: Record<string, unknown>[];
    };
    initial.projects = [
      ...initial.projects,
      {
        ...initial.projects[0],
        id: "ws-a-other",
        name: "A other",
        cwd: "/tmp/a-other",
      },
    ];
    initial.windowSlots = [{ ...initial.windowSlots[0], activeWorkspaceId: "ws-a-other" }];
    const fixture = await createFixture({ initialState: initial });
    fixtures.push(fixture);
    const lastView = "cycled-view-4100";
    for (let index = 0; index < 4100; index += 1) {
      const viewId = `cycled-view-${index + 1}`;
      fixture.runtime.setGitInterest(viewId, "ws-a1", "/tmp/a1", "detail", true, "win-1", 1);
      fixture.runtime.setGitInterest(viewId, "ws-a1", "/tmp/a1", "detail", false, "win-1", 2);
    }
    fixture.runtime.setGitInterest(lastView, "ws-a1", "/tmp/a1", "detail", true, "win-1", 1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fixture.runtime._gitInterestGenerationCountForTest()).toBeLessThanOrEqual(4096);
    expect(fixture.git.interestedWorkspaces.map((workspace: { id: string }) => workspace.id)).not.toContain("ws-a1");
  });

  test("profile switch clears the old window view owner and tracks the restored profile workspace", async () => {
    const fixture = await createFixture({ initialState: makeProfileSwitchState() });
    fixtures.push(fixture);
    fixture.runtime.setGitInterest("git-pane", "ws-a1", "/tmp/a1", "detail", true, "win-1", 1);
    await new Promise((resolve) => setImmediate(resolve));
    await fixture.runtime.activateProfileInWindow("profile-b", "win-1");
    await new Promise((resolve) => setImmediate(resolve));
    expect(fixture.git.interestedWorkspaces.map((w: any) => w.id)).toContain("ws-b1");
    expect(fixture.git.interestedWorkspaces.map((w: any) => w.id)).not.toContain("ws-a1");
  });

  test("same and cross-profile roots remain interested until their last window or pane owner leaves", async () => {
    const initial = makeProfileSwitchState() as unknown as {
      projects: Record<string, unknown>[];
      windowSlots: Record<string, unknown>[];
    };
    initial.projects = [
      { ...initial.projects[0], id: "p1-x", cwd: "/tmp/x", gitRoots: ["/tmp/x"] },
      { ...initial.projects[0], id: "p1-y", cwd: "/tmp/y", gitRoots: ["/tmp/y"] },
      { ...initial.projects[1], id: "p2-x", cwd: "/tmp/x", gitRoots: ["/tmp/x"] },
    ];
    initial.windowSlots = [
      { ...initial.windowSlots[0], id: "win-a", profileId: "profile-a", activeWorkspaceId: "p1-x" },
      { ...initial.windowSlots[0], id: "win-b", profileId: "profile-a", activeWorkspaceId: "p1-y" },
      { ...initial.windowSlots[0], id: "win-c", profileId: "profile-b", activeWorkspaceId: "p2-x" },
    ];
    const fixture = await createFixture({ initialState: initial });
    fixtures.push(fixture);
    fixture.runtime.setGitInterest("view-x-a", "p1-x", "/tmp/x", "detail", true, "win-a", 1);
    fixture.runtime.setGitInterest("view-y-b", "p1-y", "/tmp/y", "detail", true, "win-b", 1);
    fixture.runtime.setGitInterest("view-x-c", "p2-x", "/tmp/x", "detail", true, "win-c", 1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fixture.git.interestedWorkspaces.map((w: any) => w.id).sort()).toEqual(["p1-x", "p1-y", "p2-x"]);

    await fixture.runtime.removeWindowSlot("win-a");
    await new Promise((resolve) => setImmediate(resolve));
    expect(fixture.git.interestedWorkspaces.map((w: any) => w.id).sort()).toEqual(["p1-y", "p2-x"]);
    expect(fixture.git.interestedWorkspaces.some((w: any) => w.cwd === "/tmp/x")).toBe(true);
  });

  test("older slow registration cannot apply a stale interested-workspace union", async () => {
    const initial = makeProfileSwitchState() as unknown as {
      projects: Record<string, unknown>[];
      windowSlots: Record<string, unknown>[];
    };
    initial.projects = [
      { ...initial.projects[0], id: "p1-x", cwd: "/tmp/x", gitRoots: ["/tmp/x"] },
      { ...initial.projects[0], id: "p1-y", cwd: "/tmp/y", gitRoots: ["/tmp/y"] },
    ];
    const fixture = await createFixture({ initialState: initial });
    fixtures.push(fixture);
    let release!: () => void;
    let first = true;
    fixture.git.registerWorkspaces = vi.fn(() =>
      first
        ? ((first = false),
          new Promise<void>((resolve) => {
            release = resolve;
          }))
        : Promise.resolve(),
    );
    const setTargets = vi.spyOn(fixture.git, "setInterestedWorkspaces");
    fixture.runtime.setGitInterest("slow-view", "p1-x", "/tmp/x", "detail", true, "win-1", 1);
    await new Promise((resolve) => setImmediate(resolve));
    fixture.runtime.setGitInterest("fast-view", "p1-y", "/tmp/y", "detail", true, "win-1", 1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(setTargets).toHaveBeenCalledTimes(1);
    expect(fixture.git.interestedWorkspaces.map((w: any) => w.id)).toContain("p1-y");
    release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(setTargets).toHaveBeenCalledTimes(1);
  });
});

describe("Git refresh acknowledgement", () => {
  test("a root-specific refresh only invalidates that root and can acknowledge without building the desktop state", async () => {
    const root = path.resolve("first-root");
    const other = path.resolve("second-root");
    const fixture = await createFixture({
      initialState: {
        workspaces: [{ id: "multi", name: "Multi", kind: "terminal", cwd: root, panels: [], gitRoots: [root, other] }],
        profiles: [{ id: "default", name: "Default" }],
        windowSlots: [],
      },
    });
    fixtures.push(fixture);
    const refresh = vi.spyOn(fixture.git, "refreshWorkspaces").mockResolvedValue({});
    const invalidate = vi.spyOn(fixture.git, "invalidateSnapshotCache");
    const payloadGitMap = vi.spyOn(fixture.git, "getProjectMap");
    expect(fixture.runtime.getWorkspaceProfileId("multi")).toBe("default");
    expect(fixture.runtime.getWorkspaceProfileId("missing")).toBeNull();
    // The refresh uses the root as stored, which is normalized to forward slashes on Windows.
    const storedOther = fixture.store.getState().workspaces.find((w: any) => w.id === "multi")!.gitRoots![1];
    await fixture.runtime.refreshGitState("multi", { force: true, rootPath: other, ackOnly: true });
    expect(invalidate.mock.calls).toEqual([["multi", storedOther]]);
    expect(refresh.mock.calls[0]?.[0]).toMatchObject([{ id: "multi", gitRoots: [storedOther] }]);
    expect(payloadGitMap).not.toHaveBeenCalled();
    await fixture.runtime.refreshGitState("multi", { rootPath: other });
    expect(payloadGitMap).toHaveBeenCalledOnce();
  });

  test("manual refresh responds without waiting for a slow Git read", async () => {
    const fixture = await createFixture({
      initialState: {
        workspaces: [{ id: "ws-slow", name: "Slow", kind: "terminal", cwd: "/tmp/slow", panels: [] }],
        profiles: [{ id: "default", name: "Default" }],
        windowSlots: [],
      },
    });
    fixtures.push(fixture);
    let finish!: () => void;
    const refresh = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    fixture.git.refreshWorkspaces = refresh;
    await expect(fixture.runtime.refreshGitState(null, { force: true }, "win-1")).rejects.toThrow(
      /Workspace id is required/,
    );
    await expect(
      fixture.runtime.refreshGitState("ws-slow", { force: true, rootPath: "/tmp/not-this-repo" }),
    ).rejects.toThrow(/root is not part/);
    expect(refresh).not.toHaveBeenCalled();
    const result = await Promise.race([
      fixture.runtime.refreshGitState("ws-slow", { force: true, rootPath: "/tmp/slow" }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("refresh acknowledgement waited for Git")), 250)),
    ]);
    expect(result).toBeDefined();
    expect(refresh).toHaveBeenCalledTimes(1);
    finish();
  });
});

describe("Git root path authorization", () => {
  test("uses exact normalized path casing and preserves POSIX backslashes", async () => {
    const canonical = path.resolve("RootCaseAuthorization");
    const childRoot = path.resolve("root-path-parent", "child");
    const fixture = await createFixture({
      initialState: {
        workspaces: [
          { id: "ws-root", name: "Root", kind: "terminal", cwd: canonical, panels: [], gitRoots: [] },
          {
            id: "ws-multi-root",
            name: "Multi Root",
            kind: "terminal",
            cwd: path.dirname(childRoot),
            panels: [],
            gitRoots: [childRoot],
          },
        ],
      },
    });
    fixtures.push(fixture);
    fixture.git.refreshWorkspaces = vi.fn(async () => undefined);
    await fixture.runtime.refreshGitState("ws-root", { rootPath: canonical });
    await expect(fixture.runtime.refreshGitState("ws-root", { rootPath: canonical.toUpperCase() })).rejects.toThrow(
      /root is not part/,
    );

    if (process.platform !== "win32") {
      const backslashAlias = childRoot.replace(`${path.sep}child`, "\\child");
      await expect(fixture.runtime.refreshGitState("ws-multi-root", { rootPath: backslashAlias })).rejects.toThrow(
        /root is not part/,
      );
    }
  });
});

describe("worktree folder watchers", () => {
  test("stop() closes them and drops a change that was still waiting to be synced", async () => {
    const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-tree-watch-"));
    tempPaths.push(parentDir);
    const treeDir = path.join(parentDir, ".strideterm", "tree");
    await fs.mkdir(treeDir, { recursive: true });
    vi.mocked(watch).mockClear();
    const fixture = await createFixture({
      initialState: {
        workspaces: [{ id: "parent", name: "Parent", kind: "terminal", cwd: parentDir, panels: [] }],
      },
    });
    tempPaths.push(fixture.userDataPath);
    const index = vi.mocked(watch).mock.calls.findIndex(([dir]) => dir === treeDir);
    expect(index).toBeGreaterThanOrEqual(0);
    const onChange = vi.mocked(watch).mock.calls[index].at(-1) as unknown as () => void;
    const close = vi.spyOn(vi.mocked(watch).mock.results[index].value, "close");

    const branchDir = path.join(treeDir, "late-branch");
    await fs.mkdir(branchDir);
    onChange();
    await fixture.runtime.stop();
    expect(close).toHaveBeenCalledTimes(1);

    // Longer than the watcher's 500 ms debounce.
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(fixture.store.getState().workspaces.map((workspace: { cwd: string }) => workspace.cwd)).not.toContain(
      branchDir,
    );
  });
});
/* eslint-enable @typescript-eslint/no-explicit-any */
