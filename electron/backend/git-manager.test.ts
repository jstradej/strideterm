/// <reference types="node" />
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { describe, expect, test, vi } from "vitest";
import { GitManager } from "./git-manager.js";
import { runEffect } from "./effect/runtime.js";
import { reconfigureLogger } from "./logger.js";
import {
  registerGitManagerCleanup,
  createGitFixture,
  createExecMock,
  GIT_AVAILABLE,
  tempPaths,
} from "../../test/helpers/git-manager-harness.js";

registerGitManagerCleanup();

describe("GitManager", () => {
  test("inspectWorkspace returns enriched worktree, sync, and changes snapshot", async () => {
    const { root, sibling } = await createGitFixture();
    const execGitImpl = createExecMock({
      [`${root}::rev-parse --show-toplevel`]: { stdout: `${root}\n`, stderr: "" },
      [`${root}::rev-parse --abbrev-ref HEAD`]: { stdout: "feature-x\n", stderr: "" },
      [`${root}::remote -v`]: {
        stdout:
          "origin\thttps://dev.azure.com/acme/Platform/_git/web-app (fetch)\norigin\thttps://dev.azure.com/acme/Platform/_git/web-app (push)\n",
        stderr: "",
      },
      [`${root}::rev-list --count HEAD`]: { stdout: "42\n", stderr: "" },
      [`${root}::status --porcelain=v2 --branch --untracked-files=all`]: {
        stdout: [
          "# branch.oid abcdef",
          "# branch.head feature-x",
          "# branch.upstream origin/feature-x",
          "# branch.ab +2 -1",
          "1 M. N... 100644 100644 100644 abc def src/app.js",
          "1 .M N... 100644 100644 100644 abc def config/app.json",
          "? docs/notes.md",
        ].join("\n"),
        stderr: "",
      },
      [`${root}::status --short`]: { stdout: "M  src/app.js\n M config/app.json\n?? docs/notes.md\n", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18`]: {
        stdout: "abc123\t2 hours ago\tJane\t(HEAD -> feature-x)\tRefine git tab",
        stderr: "",
      },
      [`${root}::rev-parse --git-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::rev-parse --git-common-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::worktree list --porcelain`]: {
        stdout: [
          `worktree ${root}`,
          "HEAD abcdef1",
          "branch refs/heads/main",
          "",
          `worktree ${sibling}`,
          "HEAD bcdefa2",
          "branch refs/heads/feature-y",
          "",
        ].join("\n"),
        stderr: "",
      },
      [`${root}::for-each-ref --format=%(refname:short) refs/heads refs/remotes`]: {
        stdout: "feature-x\nmain\norigin/feature-x\norigin/main\n",
        stderr: "",
      },
      [`${root}::rev-list --left-right --count HEAD...main`]: { stdout: "3\t1\n", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18 main..HEAD`]: {
        stdout: "bbb222\t1 hour ago\tJane\t\tAdd compare panel",
        stderr: "",
      },
      [`${root}::diff --name-status main...HEAD`]: { stdout: "M\tsrc/app.js\nA\tdocs/notes.md\n", stderr: "" },
      [`${root}::diff --shortstat main...HEAD`]: {
        stdout: " 2 files changed, 7 insertions(+), 1 deletion(-)\n",
        stderr: "",
      },
      [`${root}::diff --cached --shortstat`]: { stdout: " 1 file changed, 5 insertions(+)\n", stderr: "" },
      [`${root}::diff --shortstat`]: { stdout: " 1 file changed, 2 deletions(-)\n", stderr: "" },
      [`${root}::diff --name-only --diff-filter=U`]: { stdout: "", stderr: "" },
      [`${sibling}::status --short`]: { stdout: " M src/other.js\n", stderr: "" },
    });
    const manager = new GitManager({ execGitImpl, now: () => new Date("2026-03-17T12:00:00.000Z") });
    manager.detectLazygit = async () => ({
      available: true,
      backend: "host",
      error: "",
      launch: { file: "lazygit", args: [] },
    });

    const snapshot = await manager.inspectWorkspace({ id: "frontend", cwd: root, kind: "terminal" });

    expect(snapshot.available).toBe(true);
    expect(snapshot.branch).toBe("feature-x");
    expect((snapshot.remotes as Record<string, string>).origin).toBe(
      "https://dev.azure.com/acme/Platform/_git/web-app",
    );
    expect(snapshot.baseBranch).toBe("main");
    expect(snapshot.aheadCount).toBe(2);
    expect(snapshot.behindCount).toBe(1);
    expect((snapshot.staged as Array<{ path: string }>).map((entry) => entry.path)).toEqual(["src/app.js"]);
    expect((snapshot.unstaged as Array<{ path: string }>).map((entry) => entry.path)).toEqual(["config/app.json"]);
    expect((snapshot.untracked as Array<{ path: string }>).map((entry) => entry.path)).toEqual(["docs/notes.md"]);
    expect(snapshot.diffStat).toMatchObject({
      files: 3,
      insertions: 5,
      deletions: 2,
    });
    expect(snapshot.compareWithBase).toMatchObject({
      baseBranch: "main",
      aheadCount: 3,
      behindCount: 1,
    });
    expect(snapshot.siblingWorktrees as unknown[]).toHaveLength(2);
    expect((snapshot.siblingWorktrees as Array<Record<string, unknown>>)[1]).toMatchObject({
      branch: "feature-y",
      dirty: false,
      dirtyKnown: false,
      dirtyStale: false,
    });
    expect(snapshot.lastFetchAt).toBeTruthy();
  });

  test("inspectWorkspace marks the snapshot unavailable when Git status fails", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn(async (cwd: string, args: string[]) => {
      if (args.join(" ") === "rev-parse --show-toplevel") return { stdout: `${cwd}\n`, stderr: "" };
      if (args.join(" ") === "--no-optional-locks status --porcelain=v2 --branch -z --untracked-files=all")
        throw new Error("fatal: index file corrupt");
      return { stdout: "", stderr: "" };
    });
    const manager = new GitManager({ execGitImpl });
    manager.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });
    const winstonLogger = reconfigureLogger();
    const warnSpy = vi.spyOn(winstonLogger, "warn").mockImplementation(() => winstonLogger);

    try {
      const snapshot = await manager.inspectWorkspace({ id: "workspace-status-error", cwd: root, kind: "terminal" });

      expect(snapshot.available).toBe(false);
      expect(snapshot.error).toContain("index file corrupt");
      expect(warnSpy).toHaveBeenCalledWith(
        "git inspect failed",
        expect.objectContaining({ workspaceId: "workspace-status-error", label: "git" }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test.skipIf(!GIT_AVAILABLE)("inspectWorkspace keeps a normal unborn branch available", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-unborn-inspect-"));
    tempPaths.push(root);
    execFileSync("git", ["init", "--quiet", root], { stdio: "ignore", windowsHide: true });
    const manager = new GitManager();
    manager.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });

    const snapshot = await manager.inspectWorkspace({ id: "workspace-unborn", cwd: root, kind: "terminal" });

    expect(snapshot.available).toBe(true);
    expect(snapshot.branch).toBeTruthy();
    expect(snapshot.dirty).toBe(false);
  });

  test.skipIf(!GIT_AVAILABLE)("inspectWorkspace lists the files of a new untracked directory", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-untracked-dir-"));
    tempPaths.push(root);
    execFileSync("git", ["init", "--quiet", root], { stdio: "ignore", windowsHide: true });
    await fs.mkdir(path.join(root, "kafka", "auth"), { recursive: true });
    await fs.writeFile(path.join(root, "kafka", "auth", "A.java"), "a\n", "utf8");
    await fs.writeFile(path.join(root, "kafka", "auth", "B.java"), "b\n", "utf8");
    const manager = new GitManager();
    manager.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });

    const snapshot = await manager.inspectWorkspace({ id: "workspace-untracked-dir", cwd: root, kind: "terminal" });

    const untracked = (snapshot.untracked as Array<{ path: string }>).map((entry) => entry.path).sort();
    expect(untracked).toEqual(["kafka/auth/A.java", "kafka/auth/B.java"]);
    expect(snapshot.dirtyCount).toBe(2);
  });

  test("inspectWorkspace marks per-sibling branchMerged via git branch --merged", async () => {
    const { root } = await createGitFixture();
    const siblingMain = path.join(root, ".strideterm", "tree", "main-wt");
    const siblingMerged = path.join(root, ".strideterm", "tree", "feature-merged");
    const siblingActive = path.join(root, ".strideterm", "tree", "feature-active");
    await fs.mkdir(siblingMain, { recursive: true });
    await fs.mkdir(siblingMerged, { recursive: true });
    await fs.mkdir(siblingActive, { recursive: true });

    const execGitImpl = createExecMock({
      [`${root}::rev-parse --show-toplevel`]: { stdout: `${root}\n`, stderr: "" },
      [`${root}::rev-parse --abbrev-ref HEAD`]: { stdout: "feature-x\n", stderr: "" },
      [`${root}::remote -v`]: { stdout: "", stderr: "" },
      [`${root}::rev-list --count HEAD`]: { stdout: "10\n", stderr: "" },
      [`${root}::status --porcelain=v2 --branch --untracked-files=all`]: {
        stdout: "# branch.head feature-x\n",
        stderr: "",
      },
      [`${root}::status --short`]: { stdout: "", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18`]: { stdout: "", stderr: "" },
      [`${root}::rev-parse --git-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::rev-parse --git-common-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::worktree list --porcelain`]: {
        stdout: [
          `worktree ${root}`,
          "HEAD aaaa111",
          "branch refs/heads/feature-x",
          "",
          `worktree ${siblingMain}`,
          "HEAD bbbb222",
          "branch refs/heads/main",
          "",
          `worktree ${siblingMerged}`,
          "HEAD cccc333",
          "branch refs/heads/feature-merged",
          "",
          `worktree ${siblingActive}`,
          "HEAD dddd444",
          "branch refs/heads/feature-active",
          "",
        ].join("\n"),
        stderr: "",
      },
      [`${root}::for-each-ref --format=%(refname:short) refs/heads refs/remotes`]: {
        stdout: "feature-x\nmain\nfeature-merged\nfeature-active\n",
        stderr: "",
      },
      [`${root}::merge-base HEAD main`]: { stdout: "aaaaaaa\n", stderr: "" },
      [`${root}::rev-list --count aaaaaaa..HEAD`]: { stdout: "2\n", stderr: "" },
      [`${root}::rev-list --left-right --count HEAD...main`]: { stdout: "2\t0\n", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18 main..HEAD`]: {
        stdout: "",
        stderr: "",
      },
      [`${root}::diff --name-status main...HEAD`]: { stdout: "", stderr: "" },
      [`${root}::diff --shortstat main...HEAD`]: { stdout: "", stderr: "" },
      [`${root}::diff --cached --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --name-only --diff-filter=U`]: { stdout: "", stderr: "" },
      [`${root}::branch --merged main --format=%(refname:short)`]: {
        stdout: "main\nfeature-merged\n",
        stderr: "",
      },
      [`${siblingMain}::status --short`]: { stdout: "", stderr: "" },
      [`${siblingMerged}::status --short`]: { stdout: "", stderr: "" },
      [`${siblingActive}::status --short`]: { stdout: "", stderr: "" },
    });
    const manager = new GitManager({ execGitImpl });
    manager.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });

    const snapshot = await manager.inspectWorkspace({ id: "frontend", cwd: root, kind: "terminal" });

    expect(snapshot.branch).toBe("feature-x");
    expect(snapshot.baseBranch).toBe("main");
    const siblings = snapshot.siblingWorktrees as Array<{ branch: string; branchMerged: boolean }>;
    const merged = siblings.find((e) => e.branch === "feature-merged");
    const active = siblings.find((e) => e.branch === "feature-active");
    const mainEntry = siblings.find((e) => e.branch === "main");
    expect(merged?.branchMerged).toBe(true);
    expect(active?.branchMerged).toBe(false);
    expect(mainEntry?.branchMerged).toBe(false);
  });

  test("inspectWorkspace detects active merge operation and conflicts", async () => {
    const { root } = await createGitFixture();
    await fs.writeFile(path.join(root, ".git", "MERGE_HEAD"), "abcdef\n", "utf8");
    const execGitImpl = createExecMock({
      [`${root}::rev-parse --show-toplevel`]: { stdout: `${root}\n`, stderr: "" },
      [`${root}::rev-parse --abbrev-ref HEAD`]: { stdout: "feature-x\n", stderr: "" },
      [`${root}::remote -v`]: { stdout: "", stderr: "" },
      [`${root}::rev-list --count HEAD`]: { stdout: "1\n", stderr: "" },
      [`${root}::status --porcelain=v2 --branch --untracked-files=all`]: {
        stdout: "# branch.head feature-x\nu UU N... 100644 100644 100644 100644 abc def ghi src/app.js\n",
        stderr: "",
      },
      [`${root}::status --short`]: { stdout: "UU src/app.js\n", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18`]: { stdout: "", stderr: "" },
      [`${root}::rev-parse --git-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::rev-parse --git-common-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::worktree list --porcelain`]: {
        stdout: `worktree ${root}\nHEAD abc\nbranch refs/heads/feature-x\n`,
        stderr: "",
      },
      [`${root}::for-each-ref --format=%(refname:short) refs/heads refs/remotes`]: {
        stdout: "feature-x\nmain\n",
        stderr: "",
      },
      [`${root}::diff --cached --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --name-only --diff-filter=U`]: { stdout: "src/app.js\n", stderr: "" },
    });
    const manager = new GitManager({ execGitImpl });
    manager.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });

    const snapshot = await manager.inspectWorkspace({ id: "frontend", cwd: root, kind: "terminal" });

    expect(snapshot.operationState).toMatchObject({
      kind: "merge",
      inProgress: true,
      conflicts: ["src/app.js"],
      canContinue: true,
      canAbort: true,
    });
  });

  test("inspectWorkspace prefers remote base branch when local main is missing", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = createExecMock({
      [`${root}::rev-parse --show-toplevel`]: { stdout: `${root}\n`, stderr: "" },
      [`${root}::rev-parse --abbrev-ref HEAD`]: { stdout: "feature-x\n", stderr: "" },
      [`${root}::remote -v`]: { stdout: "", stderr: "" },
      [`${root}::rev-list --count HEAD`]: { stdout: "1\n", stderr: "" },
      [`${root}::status --porcelain=v2 --branch --untracked-files=all`]: {
        stdout: "# branch.head feature-x\n# branch.upstream origin/feature-x\n",
        stderr: "",
      },
      [`${root}::status --short`]: { stdout: "", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18`]: { stdout: "", stderr: "" },
      [`${root}::rev-parse --git-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::rev-parse --git-common-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::worktree list --porcelain`]: {
        stdout: `worktree ${root}\nHEAD abc\nbranch refs/heads/feature-x\n`,
        stderr: "",
      },
      [`${root}::for-each-ref --format=%(refname:short) refs/heads refs/remotes`]: {
        stdout: "feature-x\norigin/main\norigin/feature-x\n",
        stderr: "",
      },
      [`${root}::rev-list --left-right --count HEAD...origin/main`]: { stdout: "1\t0\n", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18 origin/main..HEAD`]: {
        stdout: "",
        stderr: "",
      },
      [`${root}::diff --name-status origin/main...HEAD`]: { stdout: "", stderr: "" },
      [`${root}::diff --shortstat origin/main...HEAD`]: { stdout: "", stderr: "" },
      [`${root}::diff --cached --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --name-only --diff-filter=U`]: { stdout: "", stderr: "" },
    });
    const manager = new GitManager({ execGitImpl });
    manager.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });

    const snapshot = await manager.inspectWorkspace({ id: "frontend", cwd: root, kind: "terminal" });

    expect(snapshot.baseBranch).toBe("origin/main");
    expect((snapshot.compareWithBase as { baseBranch: string }).baseBranch).toBe("origin/main");
  });

  // Regression: a PR author's managed worktree pushes the SOURCE branch, so
  // basing the snapshot on origin/<source> is a self-comparison (0/0). That
  // pinned the base to the branch itself → "nothing to pull" → the Update
  // button was permanently disabled. An author must base on the PR TARGET.
  test("inspectWorkspace bases a PR author's worktree on the target branch, not the source", async () => {
    const { root } = await createGitFixture();
    const branch = "pr-30742-jdoe-ABC-756000-email-watcher";
    const execGitImpl = createExecMock({
      [`${root}::rev-parse --show-toplevel`]: { stdout: `${root}\n`, stderr: "" },
      [`${root}::rev-parse --abbrev-ref HEAD`]: { stdout: `${branch}\n`, stderr: "" },
      [`${root}::remote -v`]: { stdout: "", stderr: "" },
      [`${root}::rev-list --count HEAD`]: { stdout: "5\n", stderr: "" },
      [`${root}::status --porcelain=v2 --branch --untracked-files=all`]: {
        stdout: `# branch.head ${branch}\n# branch.upstream origin/jdoe/ABC-756000-email-watcher\n`,
        stderr: "",
      },
      [`${root}::status --short`]: { stdout: "", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18`]: { stdout: "", stderr: "" },
      [`${root}::rev-parse --git-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::rev-parse --git-common-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::worktree list --porcelain`]: {
        stdout: `worktree ${root}\nHEAD abc\nbranch refs/heads/${branch}\n`,
        stderr: "",
      },
      [`${root}::for-each-ref --format=%(refname:short) refs/heads refs/remotes`]: {
        stdout: `${branch}\ndevelop\norigin/develop\norigin/jdoe/ABC-756000-email-watcher\n`,
        stderr: "",
      },
      // Base comparison runs against origin/develop (the PR target) — 2 ahead, 11 behind.
      [`${root}::rev-list --left-right --count HEAD...origin/develop`]: { stdout: "2\t11\n", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18 origin/develop..HEAD`]: {
        stdout: "",
        stderr: "",
      },
      [`${root}::diff --name-status origin/develop...HEAD`]: { stdout: "", stderr: "" },
      [`${root}::diff --shortstat origin/develop...HEAD`]: { stdout: "", stderr: "" },
      [`${root}::diff --cached --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --name-only --diff-filter=U`]: { stdout: "", stderr: "" },
    });
    const manager = new GitManager({ execGitImpl });
    manager.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });

    const snapshot = await manager.inspectWorkspace({
      id: "review-author",
      cwd: root,
      kind: "terminal",
      review: {
        role: "author",
        pullRequest: {
          sourceRefName: "refs/heads/jdoe/ABC-756000-email-watcher",
          targetRefName: "refs/heads/develop",
        },
      },
    });

    expect(snapshot.baseBranch).toBe("origin/develop");
    const cmp = snapshot.compareWithBase as { baseBranch: string; behindCount: number };
    expect(cmp.baseBranch).toBe("origin/develop");
    expect(cmp.behindCount).toBe(11);
  });

  // Reviewers (non-author) keep basing on origin/<source>: their checkout is
  // measured against the pushed source branch. Guards the author fix above
  // from regressing the reviewer path.
  test("inspectWorkspace keeps a reviewer's worktree based on the PR source branch", async () => {
    const { root } = await createGitFixture();
    const branch = "pr-29806-jdoe-feature";
    const src = "jdoe/feature";
    const execGitImpl = createExecMock({
      [`${root}::rev-parse --show-toplevel`]: { stdout: `${root}\n`, stderr: "" },
      [`${root}::rev-parse --abbrev-ref HEAD`]: { stdout: `${branch}\n`, stderr: "" },
      [`${root}::remote -v`]: { stdout: "", stderr: "" },
      [`${root}::rev-list --count HEAD`]: { stdout: "5\n", stderr: "" },
      [`${root}::status --porcelain=v2 --branch --untracked-files=all`]: {
        stdout: `# branch.head ${branch}\n# branch.upstream origin/${src}\n`,
        stderr: "",
      },
      [`${root}::status --short`]: { stdout: "", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18`]: { stdout: "", stderr: "" },
      [`${root}::rev-parse --git-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::rev-parse --git-common-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::worktree list --porcelain`]: {
        stdout: `worktree ${root}\nHEAD abc\nbranch refs/heads/${branch}\n`,
        stderr: "",
      },
      [`${root}::for-each-ref --format=%(refname:short) refs/heads refs/remotes`]: {
        stdout: `${branch}\norigin/develop\norigin/${src}\n`,
        stderr: "",
      },
      [`${root}::rev-list --left-right --count HEAD...origin/${src}`]: { stdout: "0\t0\n", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18 origin/${src}..HEAD`]: {
        stdout: "",
        stderr: "",
      },
      [`${root}::diff --name-status origin/${src}...HEAD`]: { stdout: "", stderr: "" },
      [`${root}::diff --shortstat origin/${src}...HEAD`]: { stdout: "", stderr: "" },
      [`${root}::diff --cached --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --name-only --diff-filter=U`]: { stdout: "", stderr: "" },
    });
    const manager = new GitManager({ execGitImpl });
    manager.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });

    const snapshot = await manager.inspectWorkspace({
      id: "review-reviewer",
      cwd: root,
      kind: "terminal",
      review: {
        role: "reviewer",
        pullRequest: { sourceRefName: `refs/heads/${src}`, targetRefName: "refs/heads/develop" },
      },
    });

    expect(snapshot.baseBranch).toBe(`origin/${src}`);
  });

  // An unpublished quickfix branch has no upstream (aheadCount 0) and no PR target: its own commits are only
  // visible against the base it was branched from, which is recorded — so it is used, not guessed.
  test("inspectWorkspace bases a quickfix with no PR on its recorded base branch", async () => {
    const { root } = await createGitFixture();
    const branch = "jdoe/bump";
    const execGitImpl = createExecMock({
      [`${root}::rev-parse --show-toplevel`]: { stdout: `${root}\n`, stderr: "" },
      [`${root}::rev-parse --abbrev-ref HEAD`]: { stdout: `${branch}\n`, stderr: "" },
      [`${root}::remote -v`]: { stdout: "", stderr: "" },
      [`${root}::rev-list --count HEAD`]: { stdout: "5\n", stderr: "" },
      [`${root}::status --porcelain=v2 --branch --untracked-files=all`]: {
        stdout: `# branch.head ${branch}\n`,
        stderr: "",
      },
      [`${root}::status --short`]: { stdout: "", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18`]: { stdout: "", stderr: "" },
      [`${root}::rev-parse --git-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::rev-parse --git-common-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::worktree list --porcelain`]: {
        stdout: `worktree ${root}\nHEAD abc\nbranch refs/heads/${branch}\n`,
        stderr: "",
      },
      [`${root}::for-each-ref --format=%(refname:short) refs/heads refs/remotes`]: {
        stdout: `${branch}\norigin/main\norigin/develop\n`,
        stderr: "",
      },
      [`${root}::rev-list --left-right --count HEAD...origin/develop`]: { stdout: "1\t0\n", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18 origin/develop..HEAD`]: {
        stdout: "",
        stderr: "",
      },
      [`${root}::diff --name-status origin/develop...HEAD`]: { stdout: "", stderr: "" },
      [`${root}::diff --shortstat origin/develop...HEAD`]: { stdout: "", stderr: "" },
      [`${root}::diff --cached --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --name-only --diff-filter=U`]: { stdout: "", stderr: "" },
    });
    const manager = new GitManager({ execGitImpl });
    manager.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });

    const snapshot = await manager.inspectWorkspace({
      id: "quickfix",
      cwd: root,
      kind: "terminal",
      review: { role: "author", pullRequest: undefined },
      quickfix: { baseBranch: "develop", branchName: branch },
    });

    expect(snapshot.baseBranch).toBe("origin/develop");
    expect(snapshot.aheadCount).toBe(0);
    expect((snapshot.compareWithBase as { aheadCount: number }).aheadCount).toBe(1);
  });

  test("mergeIntoCurrent refuses dirty workspace without explicit stash flow", async () => {
    const { root } = await createGitFixture();
    const manager = new GitManager({ execGitImpl: vi.fn() });
    manager.inspectWorkspace = vi.fn().mockResolvedValue({
      available: true,
      branch: "feature-x",
      baseBranch: "main",
      upstream: "origin/feature-x",
      aheadCount: 2,
      behindCount: 0,
      dirty: true,
      operationState: { kind: "idle", inProgress: false, conflicts: [] },
    });

    const result = await manager.mergeIntoCurrent({ id: "frontend", cwd: root }, { baseBranch: "main" });

    expect(result.ok).toBe(false);
    expect(result.summary).toContain("Working tree is dirty");
    expect(manager.execGitImpl).not.toHaveBeenCalled();
  });

  test("rebaseOnto stashes dirty changes, runs rebase, and restores stash", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi
      .fn()
      .mockResolvedValueOnce({ stdout: "Saved working directory and index state\n", stderr: "" })
      .mockResolvedValueOnce({ stdout: "Successfully rebased\n", stderr: "" })
      .mockResolvedValueOnce({ stdout: "On feature-x: strideterm-rebase-2026-03-17T12:00:00.000Z\n", stderr: "" })
      .mockResolvedValueOnce({ stdout: "Dropped refs/stash@{0}\n", stderr: "" });
    const manager = new GitManager({ execGitImpl, now: () => new Date("2026-03-17T12:00:00.000Z") });
    manager.inspectWorkspace = vi.fn().mockResolvedValueOnce({
      available: true,
      branch: "feature-x",
      baseBranch: "main",
      upstream: "origin/feature-x",
      aheadCount: 1,
      behindCount: 0,
      dirty: true,
      operationState: { kind: "idle", inProgress: false, conflicts: [] },
    });

    const result = await manager.rebaseOnto({ id: "frontend", cwd: root }, { baseBranch: "main", stashDirty: true });

    expect(result.ok).toBe(true);
    expect(execGitImpl).toHaveBeenNthCalledWith(
      1,
      root,
      expect.arrayContaining(["stash", "push", "--include-untracked"]),
    );
    expect(execGitImpl).toHaveBeenNthCalledWith(2, root, ["rebase", "main"]);
    expect(execGitImpl).toHaveBeenNthCalledWith(3, root, ["stash", "list", "-1", "--format=%gs"]);
    expect(execGitImpl).toHaveBeenNthCalledWith(4, root, ["stash", "pop"]);
    expect(result.rawOutput).toContain("Successfully rebased");
    expect(result.warnings).not.toEqual(expect.arrayContaining([expect.stringContaining("not restored")]));
  });

  describe("runWriteAction stash guard", () => {
    const dirtySnapshot = (extra: Record<string, unknown> = {}) => ({
      available: true,
      branch: "develop",
      baseBranch: "origin/develop",
      upstream: "origin/develop",
      aheadCount: 0,
      behindCount: 235,
      dirty: true,
      operationState: { kind: "idle", inProgress: false, conflicts: [] },
      ...extra,
    });

    test("a failed stash push reports 'did not start' and never runs the action", async () => {
      const { root } = await createGitFixture();
      const execGitImpl = vi
        .fn()
        // stash push exits non-zero, no entry created
        .mockRejectedValueOnce({ stdout: "", stderr: "error: unable to stash\n" })
        // stash list: the user's own stash sits at stash@{0}
        .mockResolvedValueOnce({ stdout: "On develop: smazat\n", stderr: "" });
      const manager = new GitManager({ execGitImpl, now: () => new Date("2026-09-11T14:22:17.000Z") });
      manager.inspectWorkspace = vi.fn().mockResolvedValue(dirtySnapshot());

      const result = await manager.pull({ id: "ws", cwd: root }, { stashDirty: true });

      expect(result.ok).toBe(false);
      expect(result.summary).toBe("Pull did not start: local changes could not be stashed.");
      expect(result.rawOutput).toContain("unable to stash");
      // No pull, no pop — the user's own stash@{0} must stay untouched.
      const calls = execGitImpl.mock.calls.map((c) => c[1]);
      expect(calls).not.toContainEqual(["pull", "--ff-only"]);
      expect(calls).not.toContainEqual(["stash", "pop"]);
    });

    test("a stash push that created the entry but still failed restores it before returning", async () => {
      const { root } = await createGitFixture();
      const execGitImpl = vi
        .fn()
        .mockRejectedValueOnce({
          stdout: "Saved working directory and index state On develop: strideterm-pull-2026-09-11T14:22:17.000Z\n",
          stderr: "warning: failed to remove event-listener/nul: Permission denied\n",
        })
        .mockResolvedValueOnce({ stdout: "On develop: strideterm-pull-2026-09-11T14:22:17.000Z\n", stderr: "" })
        .mockResolvedValueOnce({ stdout: "Dropped refs/stash@{0}\n", stderr: "" });
      const manager = new GitManager({ execGitImpl, now: () => new Date("2026-09-11T14:22:17.000Z") });
      manager.inspectWorkspace = vi.fn().mockResolvedValue(dirtySnapshot());

      const result = await manager.pull({ id: "ws", cwd: root }, { stashDirty: true });

      expect(result.ok).toBe(false);
      expect(result.summary).toContain("did not start");
      expect(result.rawOutput).toContain("Permission denied");
      expect(result.rawOutput).toContain("Dropped refs/stash@{0}");
      expect(result.warnings).toContain("Local changes were restored from the stash Git had already created.");
      expect(execGitImpl).toHaveBeenNthCalledWith(3, root, ["stash", "pop"]);
    });

    test("a failed action does not pop a stash@{0} the action did not create", async () => {
      const { root } = await createGitFixture();
      const execGitImpl = vi
        .fn()
        .mockResolvedValueOnce({ stdout: "Saved working directory and index state\n", stderr: "" })
        .mockRejectedValueOnce({ stdout: "", stderr: "fatal: Not possible to fast-forward, aborting.\n" })
        // something (a hook, autoStash) pushed its own entry on top of ours
        .mockResolvedValueOnce({ stdout: "On develop: somebody else's stash\n", stderr: "" });
      const manager = new GitManager({ execGitImpl, now: () => new Date("2026-09-11T14:22:17.000Z") });
      manager.inspectWorkspace = vi.fn().mockResolvedValue(dirtySnapshot());

      const result = await manager.pull({ id: "ws", cwd: root }, { stashDirty: true });

      expect(result.ok).toBe(false);
      expect(result.summary).toBe("Pull failed.");
      expect(result.rawOutput).toContain("Not possible to fast-forward");
      expect(result.warnings).toEqual(expect.arrayContaining([expect.stringContaining("not restored automatically")]));
      expect(execGitImpl.mock.calls.map((c) => c[1])).not.toContainEqual(["stash", "pop"]);
    });

    test("on win32 an untracked file with a reserved device name blocks the stash with guidance", async () => {
      const { root } = await createGitFixture();
      const execGitImpl = vi.fn();
      const manager = new GitManager({ execGitImpl });
      manager.inspectWorkspace = vi
        .fn()
        .mockResolvedValue(dirtySnapshot({ untracked: [{ path: "docs/plan.md" }, { path: "event-listener/nul" }] }));
      const original = process.platform;
      Object.defineProperty(process, "platform", { value: "win32" });
      try {
        const result = await manager.pull({ id: "ws", cwd: root }, { stashDirty: true });
        expect(result.ok).toBe(false);
        expect(result.summary).toContain("Pull did not start");
        expect(result.summary).toContain("1 untracked file(s)");
        expect(result.rawOutput).toContain("event-listener/nul");
        expect(result.rawOutput).not.toContain("docs/plan.md");
        expect(result.rawOutput).toContain("Remove-Item -LiteralPath '\\\\?\\");
        expect(execGitImpl).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(process, "platform", { value: original });
      }
    });

    test("off win32 the same file name is not special", async () => {
      const { root } = await createGitFixture();
      const execGitImpl = vi
        .fn()
        .mockResolvedValueOnce({ stdout: "Saved working directory and index state\n", stderr: "" })
        .mockResolvedValueOnce({ stdout: "Already up to date.\n", stderr: "" })
        .mockResolvedValueOnce({ stdout: "On develop: strideterm-pull-2026-09-11T14:22:17.000Z\n", stderr: "" })
        .mockResolvedValueOnce({ stdout: "Dropped refs/stash@{0}\n", stderr: "" });
      const manager = new GitManager({ execGitImpl, now: () => new Date("2026-09-11T14:22:17.000Z") });
      manager.inspectWorkspace = vi
        .fn()
        .mockResolvedValue(dirtySnapshot({ untracked: [{ path: "event-listener/nul" }] }));
      const original = process.platform;
      Object.defineProperty(process, "platform", { value: "linux" });
      try {
        const result = await manager.pull({ id: "ws", cwd: root }, { stashDirty: true });
        expect(result.ok).toBe(true);
        expect(execGitImpl).toHaveBeenNthCalledWith(2, root, ["pull", "--ff-only"]);
      } finally {
        Object.defineProperty(process, "platform", { value: original });
      }
    });
  });

  describe("execAuthGitEffect retry policy", () => {
    // fetch/pull/push/merge/rebase all funnel through execAuthGitEffect. Only
    // transient/network-shaped stderr should be retried — a deterministic
    // failure (merge/rebase conflict, bad ref, …) never succeeds on retry, and
    // for merge/rebase specifically, retrying re-runs the command against an
    // already-started operation instead of surfacing the real conflict.

    test("retries a transient network error (regression guard for fetch/pull/push)", async () => {
      const { root } = await createGitFixture();
      const execGitImpl = vi
        .fn()
        .mockRejectedValueOnce({
          stderr: "fatal: unable to access 'https://example.com/repo.git/': Connection timed out",
          stdout: "",
        })
        .mockResolvedValueOnce({ stdout: "", stderr: "" });
      const manager = new GitManager({ execGitImpl });

      const result = await runEffect(manager.execAuthGitEffect(root, ["fetch", "--all", "--prune"]), (error) => error);

      expect(result).toEqual({ stdout: "", stderr: "" });
      expect(execGitImpl).toHaveBeenCalledTimes(2);
    });

    test("does not retry a merge conflict", async () => {
      const { root } = await createGitFixture();
      const execGitImpl = vi.fn().mockRejectedValue({
        stderr:
          "Auto-merging file.txt\nCONFLICT (content): Merge conflict in file.txt\nAutomatic merge failed; fix conflicts and then commit the result.",
        stdout: "",
        exitCode: 1,
      });
      const manager = new GitManager({ execGitImpl });

      await expect(
        runEffect(manager.execAuthGitEffect(root, ["merge", "--no-edit", "main"]), (error) => error),
      ).rejects.toMatchObject({
        _tag: "GitCommandError",
      });
      expect(execGitImpl).toHaveBeenCalledTimes(1);
    });

    test("does not retry a rebase conflict", async () => {
      const { root } = await createGitFixture();
      const execGitImpl = vi.fn().mockRejectedValue({
        stderr:
          "CONFLICT (content): Merge conflict in file.txt\nerror: could not apply abc1234... combined\nhint: Resolve all conflicts manually",
        stdout: "",
        exitCode: 1,
      });
      const manager = new GitManager({ execGitImpl });

      await expect(
        runEffect(manager.execAuthGitEffect(root, ["rebase", "main"]), (error) => error),
      ).rejects.toMatchObject({
        _tag: "GitCommandError",
      });
      expect(execGitImpl).toHaveBeenCalledTimes(1);
    });

    test("does not retry a non-transient, non-auth error on a non-merge/rebase command", async () => {
      const { root } = await createGitFixture();
      const execGitImpl = vi.fn().mockRejectedValue({
        stderr: "fatal: 'origin' does not appear to be a git repository",
        stdout: "",
        exitCode: 128,
      });
      const manager = new GitManager({ execGitImpl });

      await expect(
        runEffect(manager.execAuthGitEffect(root, ["fetch", "--all", "--prune"]), (error) => error),
      ).rejects.toMatchObject({
        _tag: "GitCommandError",
      });
      expect(execGitImpl).toHaveBeenCalledTimes(1);
    });
  });

  test("reuses cached sibling dirty state within a short inspection window", async () => {
    const { root, sibling } = await createGitFixture();
    let nowValue = new Date("2026-03-17T12:00:00.000Z");
    const execGitImpl = createExecMock({
      [`${root}::rev-parse --show-toplevel`]: { stdout: `${root}\n`, stderr: "" },
      [`${root}::rev-parse --abbrev-ref HEAD`]: { stdout: "feature-x\n", stderr: "" },
      [`${root}::remote -v`]: { stdout: "", stderr: "" },
      [`${root}::rev-list --count HEAD`]: { stdout: "42\n", stderr: "" },
      [`${root}::status --porcelain=v2 --branch --untracked-files=all`]: {
        stdout: "# branch.head feature-x\n",
        stderr: "",
      },
      [`${root}::status --short`]: { stdout: "", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18`]: { stdout: "", stderr: "" },
      [`${root}::rev-parse --git-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::rev-parse --git-common-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::worktree list --porcelain`]: {
        stdout: [
          `worktree ${root}`,
          "HEAD abcdef1",
          "branch refs/heads/main",
          "",
          `worktree ${sibling}`,
          "HEAD bcdefa2",
          "branch refs/heads/feature-y",
          "",
        ].join("\n"),
        stderr: "",
      },
      [`${root}::for-each-ref --format=%(refname:short) refs/heads refs/remotes`]: {
        stdout: "feature-x\nmain\n",
        stderr: "",
      },
      [`${root}::rev-list --left-right --count HEAD...main`]: { stdout: "0\t0\n", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18 main..HEAD`]: {
        stdout: "",
        stderr: "",
      },
      [`${root}::diff --name-status main...HEAD`]: { stdout: "", stderr: "" },
      [`${root}::diff --shortstat main...HEAD`]: { stdout: "", stderr: "" },
      [`${root}::diff --cached --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --name-only --diff-filter=U`]: { stdout: "", stderr: "" },
      [`${sibling}::status --short`]: { stdout: " M src/other.js\n", stderr: "" },
    });
    const manager = new GitManager({ execGitImpl, now: () => nowValue });
    manager.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });

    await manager.inspectWorkspace({ id: "frontend", cwd: root, kind: "terminal" });
    nowValue = new Date(nowValue.getTime() + 1000);
    await manager.inspectWorkspace({ id: "frontend", cwd: root, kind: "terminal" });

    expect(
      execGitImpl.mock.calls.filter(([cwd, args]: [string, string[]]) => cwd === sibling && args.includes("status")),
    ).toHaveLength(0);
  });

  test("refreshWorkspaces uses snapshot cache within TTL", async () => {
    let inspectCount = 0;
    let nowValue = new Date("2026-03-17T12:00:00.000Z");
    const manager = new GitManager({ execGitImpl: vi.fn(), now: () => nowValue, snapshotCacheTtlMs: 5000 });
    manager._inspectRoot = vi.fn(async (workspace, rootPath) => {
      inspectCount++;
      return { workspaceId: workspace.id, rootPath, available: true, branch: "main", inspectCount };
    });

    const workspaces = [{ id: "ws-1", cwd: "/tmp/project", kind: "terminal" }];

    await manager.refreshWorkspaces(workspaces);
    expect(inspectCount).toBe(1);

    // Within TTL — should use cache
    nowValue = new Date(nowValue.getTime() + 3000);
    await manager.refreshWorkspaces(workspaces);
    expect(inspectCount).toBe(1);

    // After TTL — should re-inspect
    nowValue = new Date(nowValue.getTime() + 3000);
    await manager.refreshWorkspaces(workspaces);
    expect(inspectCount).toBe(2);
  });

  test("hashes a full refresh once and includes its current log subject", async () => {
    const manager = new GitManager({ execGitImpl: vi.fn(), snapshotCacheTtlMs: 0 });
    const workspace = [{ id: "ws-full-revision", cwd: "/tmp/full-revision", kind: "terminal" }];
    let subjectReads = 0;
    let subject = "first subject";
    manager._inspectRoot = vi.fn(async () => {
      const logEntry: Record<string, unknown> = { hash: "a".repeat(40), shortHash: "a".repeat(7), author: "Author" };
      const serializedLogEntry = { ...logEntry };
      Object.defineProperty(logEntry, "subject", {
        enumerable: true,
        get: () => {
          subjectReads++;
          return subject;
        },
      });
      Object.defineProperty(logEntry, "toJSON", {
        value: () => ({ ...serializedLogEntry, subject }),
      });
      return { available: true, branch: "main", log: [logEntry] };
    });

    try {
      await manager.refreshWorkspaces(workspace);
      const firstRevision = manager.getSnapshot(workspace[0].id)?.dataRevision;
      expect(subjectReads).toBe(1);
      expect(manager.getSnapshot(workspace[0].id)).toMatchObject({
        physicalIdentityToken: expect.any(String),
        contentRevision: 0,
      });

      subjectReads = 0;
      subject = "updated subject";
      manager.invalidateSnapshotCache(workspace[0].id);
      await manager.refreshWorkspaces(workspace);
      expect(manager.getSnapshot(workspace[0].id)?.dataRevision).not.toBe(firstRevision);
      expect(subjectReads).toBe(1);
    } finally {
      manager.dispose();
    }
  });

  test("groups multi-root workspaces in one snapshot pass", () => {
    const workspaceCount = 3;
    class CountingSnapshotMap extends Map<string, Record<string, unknown>> {
      entriesPasses = 0;

      override entries() {
        this.entriesPasses++;
        return super.entries();
      }
    }

    const manager = new GitManager({ execGitImpl: vi.fn() });
    const snapshots = new CountingSnapshotMap();
    const flat = { workspaceId: "flat", available: true, branch: "main" };
    snapshots.set("flat", flat);
    const ids: string[] = [];
    const expectedRoots = new Map<string, [string, string, Record<string, unknown>, Record<string, unknown>]>();
    for (let index = 0; index < workspaceCount; index++) {
      const workspaceId = `multi-${index}`;
      const firstRoot = `/repos/${index}/first`;
      const secondRoot = `/repos/${index}/second`;
      const first = { workspaceId, rootPath: firstRoot, branch: "main", log: ["heavy"] };
      const second = { workspaceId, rootPath: secondRoot, branch: "feature", log: ["heavy"] };
      ids.push(workspaceId);
      expectedRoots.set(workspaceId, [firstRoot, secondRoot, first, second]);
      snapshots.set(`${workspaceId}:${firstRoot}`, first);
      snapshots.set(`${workspaceId}:${secondRoot}`, second);
    }
    manager.snapshots = snapshots;

    const workspaceMap = manager.getWorkspaceMap();
    // One map-entry pass visits all 2N+1 records, independent of workspace count.
    expect(snapshots.entriesPasses).toBe(1);
    expect(Object.keys(workspaceMap)).toEqual(["flat", ...ids]);
    expect(workspaceMap.flat).toBe(flat);
    for (const [workspaceId, [firstRoot, secondRoot, first, second]] of expectedRoots) {
      const entry = workspaceMap[workspaceId] as Record<string, unknown>;
      expect(entry).toMatchObject({ primaryRoot: firstRoot, branch: "main" });
      expect(entry.log).toBeUndefined();
      expect(entry.roots).toEqual({ [firstRoot]: first, [secondRoot]: second });
      expect((entry.roots as Record<string, unknown>)[firstRoot]).toBe(first);
      expect((entry.roots as Record<string, unknown>)[secondRoot]).toBe(second);
    }

    snapshots.entriesPasses = 0;
    expect(manager.getProjectMap()).toEqual(workspaceMap);
    expect(snapshots.entriesPasses).toBe(1);
    manager.dispose();
  });

  test("refreshWorkspaces shares in-flight inspections and revisions ignore timestamps", async () => {
    const manager = new GitManager({ execGitImpl: vi.fn(), snapshotCacheTtlMs: 0 });
    let finish!: (snapshot: Record<string, unknown>) => void;
    manager._inspectRoot = vi.fn(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          finish = resolve;
        }),
    );
    const workspace = [{ id: "ws-flight", cwd: "/tmp/project", kind: "terminal" }];
    let updates = 0;
    manager.on("updated", () => updates++);
    const first = manager.refreshWorkspaces(workspace);
    const second = manager.refreshWorkspaces(workspace);
    await vi.waitFor(() => expect(manager._inspectRoot).toHaveBeenCalledTimes(1));
    expect(manager._inspectRoot).toHaveBeenCalledTimes(1);
    finish({ available: true, branch: "main", lastUpdatedAt: "one" });
    await Promise.all([first, second]);
    const revision = manager.getSnapshot("ws-flight")?.dataRevision;
    manager.invalidateSnapshotCache("ws-flight");
    manager._inspectRoot = vi.fn(async () => ({ available: true, branch: "main", lastUpdatedAt: "two" }));
    await manager.refreshWorkspaces(workspace);
    expect(manager.getSnapshot("ws-flight")?.dataRevision).toBe(revision);
    expect(updates).toBe(1);
  });

  test("refreshWorkspaces keeps a cold result invalidated while running as stale data without rerunning it", async () => {
    const manager = new GitManager({ execGitImpl: vi.fn(), snapshotCacheTtlMs: 0 });
    const workspace = [{ id: "ws-generation", cwd: "/tmp/project", kind: "terminal" }];
    let releaseFirst!: (snapshot: Record<string, unknown>) => void;
    let calls = 0;
    manager._inspectRoot = vi.fn(() => {
      calls++;
      if (calls === 1)
        return new Promise<Record<string, unknown>>((resolve) => {
          releaseFirst = resolve;
        });
      return Promise.resolve({ available: true, branch: "new" });
    });
    const refresh = manager.refreshWorkspaces(workspace);
    await vi.waitFor(() => expect(calls).toBe(1));
    manager.invalidateSnapshotCache("ws-generation");
    releaseFirst({ available: true, branch: "old" });
    await refresh;
    expect(calls).toBe(1);
    expect(manager.getSnapshot("ws-generation")).toMatchObject({ branch: "old", stale: true });
    expect(manager.getSnapshot("ws-generation")?.refreshError).toBeFalsy();

    await manager.refreshWorkspaces(workspace);
    expect(calls).toBe(2);
    expect(manager.getSnapshot("ws-generation")?.branch).toBe("new");
    expect(manager.getSnapshot("ws-generation")?.stale).toBeFalsy();
  });

  test("refreshWorkspaces shares one physical checkout read across workspace clients", async () => {
    const manager = new GitManager({ execGitImpl: vi.fn(), snapshotCacheTtlMs: 0 });
    let release!: (snapshot: Record<string, unknown>) => void;
    manager._inspectRoot = vi.fn(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          release = resolve;
        }),
    );
    const refresh = manager.refreshWorkspaces([
      { id: "client-one", cwd: "/tmp/shared", kind: "terminal" },
      { id: "client-two", cwd: "/tmp/shared", kind: "terminal" },
    ]);
    await vi.waitFor(() => expect(manager._inspectRoot).toHaveBeenCalledTimes(1));
    release({ available: true, branch: "main" });
    await refresh;
    expect(manager.getSnapshot("client-one")?.branch).toBe("main");
    expect(manager.getSnapshot("client-two")?.branch).toBe("main");
  });

  test("invalidateSnapshotCache forces re-inspection", async () => {
    let inspectCount = 0;
    const nowValue = new Date("2026-03-17T12:00:00.000Z");
    const manager = new GitManager({ execGitImpl: vi.fn(), now: () => nowValue, snapshotCacheTtlMs: 60000 });
    manager._inspectRoot = vi.fn(async (workspace, rootPath) => {
      inspectCount++;
      return { workspaceId: workspace.id, rootPath, available: true };
    });

    const workspaces = [{ id: "ws-1", cwd: "/tmp/project", kind: "terminal" }];
    await manager.refreshWorkspaces(workspaces);
    expect(inspectCount).toBe(1);

    manager.invalidateSnapshotCache("ws-1");
    await manager.refreshWorkspaces(workspaces);
    expect(inspectCount).toBe(2);
  });

  test("invalidateSnapshotCache with no args clears all", async () => {
    let inspectCount = 0;
    const nowValue = new Date("2026-03-17T12:00:00.000Z");
    const manager = new GitManager({ execGitImpl: vi.fn(), now: () => nowValue, snapshotCacheTtlMs: 60000 });
    manager._inspectRoot = vi.fn(async (workspace, rootPath) => {
      inspectCount++;
      return { workspaceId: workspace.id, rootPath, available: true };
    });

    const workspaces = [
      { id: "ws-1", cwd: "/tmp/a", kind: "terminal" },
      { id: "ws-2", cwd: "/tmp/b", kind: "terminal" },
    ];
    await manager.refreshWorkspaces(workspaces);
    expect(inspectCount).toBe(2);

    manager.invalidateSnapshotCache();
    await manager.refreshWorkspaces(workspaces);
    expect(inspectCount).toBe(4);
  });

  test("diffPreview returns a preview for untracked files", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn(async (cwd: string, args: string[]) => {
      if (cwd !== root) {
        throw { stderr: "unexpected cwd", stdout: "" };
      }

      if (args[0] === "diff" && args[1] === "--no-index") {
        throw {
          stdout: [
            "diff --git a/empty b/new-file.txt",
            "new file mode 100644",
            "--- a/empty",
            "+++ b/new-file.txt",
            "@@ -0,0 +1 @@",
            "+hello",
          ].join("\n"),
          stderr: "",
        };
      }

      throw { stderr: `Unexpected git call: ${args.join(" ")}`, stdout: "" };
    });
    const manager = new GitManager({ execGitImpl });

    const result = await manager.diffPreview(
      { id: "frontend", cwd: root, kind: "terminal" },
      { path: "new-file.txt", scope: "untracked" },
    );

    expect(result).toMatchObject({
      ok: true,
      scope: "untracked",
      path: "new-file.txt",
    });
    expect(result.diff).toContain("new file mode");
  });

  // ─── Tag operations ──────────────────────────────────────────────

  test("listTags parses tags with remote push state", async () => {
    const { root } = await createGitFixture();
    const tagFmt = [
      "%(refname:short)",
      "%(objecttype)",
      "%(creatordate:iso8601)",
      "%(if)%(taggername)%(then)%(taggername)%(else)%(authorname)%(end)",
      "%(subject)",
      "%(objectname:short)",
    ].join("%09");
    const execGitImpl = createExecMock({
      [`${root}::for-each-ref --format=${tagFmt} --sort=-creatordate refs/tags`]: {
        stdout: [
          "v1.0.0\ttag\t2026-03-15 10:00:00 +0000\tJane\tFirst release\tabc1234",
          "v0.9.0\tcommit\t2026-03-10 09:00:00 +0000\tJane\t\tdef5678",
        ].join("\n"),
        stderr: "",
      },
      [`${root}::ls-remote --tags origin`]: {
        stdout: "abc123\trefs/tags/v1.0.0\nabc123\trefs/tags/v1.0.0^{}\n",
        stderr: "",
      },
    });
    const manager = new GitManager({ execGitImpl });

    const result = await manager.listTags({ id: "ws-1", cwd: root });

    expect(result.ok).toBe(true);
    expect(result.tags as unknown[]).toHaveLength(2);
    expect((result.tags as Array<Record<string, unknown>>)[0]).toMatchObject({
      name: "v1.0.0",
      annotated: true,
      author: "Jane",
      message: "First release",
      pushed: true,
      local: true,
    });
    expect((result.tags as Array<Record<string, unknown>>)[1]).toMatchObject({
      name: "v0.9.0",
      annotated: false,
      pushed: false,
      local: true,
    });
  });

  test("listTags includes remote-only tags not present locally", async () => {
    const { root } = await createGitFixture();
    const tagFmt = [
      "%(refname:short)",
      "%(objecttype)",
      "%(creatordate:iso8601)",
      "%(if)%(taggername)%(then)%(taggername)%(else)%(authorname)%(end)",
      "%(subject)",
      "%(objectname:short)",
    ].join("%09");
    const execGitImpl = createExecMock({
      [`${root}::for-each-ref --format=${tagFmt} --sort=-creatordate refs/tags`]: {
        stdout: "v1.0.0\ttag\t2026-03-15\tJane\tRelease\tabc1234",
        stderr: "",
      },
      [`${root}::ls-remote --tags origin`]: {
        stdout:
          "abc123\trefs/tags/v1.0.0\nabc123\trefs/tags/v1.0.0^{}\ndef456\trefs/tags/v2.0.0\ndef456\trefs/tags/v2.0.0^{}\n",
        stderr: "",
      },
    });
    const manager = new GitManager({ execGitImpl });

    const result = await manager.listTags({ id: "ws-1", cwd: root });

    expect(result.tags as unknown[]).toHaveLength(2);
    expect((result.tags as Array<Record<string, unknown>>)[0]).toMatchObject({
      name: "v1.0.0",
      local: true,
      pushed: true,
    });
    expect((result.tags as Array<Record<string, unknown>>)[1]).toMatchObject({
      name: "v2.0.0",
      local: false,
      pushed: true,
    });
  });

  test("listTags returns empty array when no tags exist", async () => {
    const { root } = await createGitFixture();
    const tagFmt = [
      "%(refname:short)",
      "%(objecttype)",
      "%(creatordate:iso8601)",
      "%(if)%(taggername)%(then)%(taggername)%(else)%(authorname)%(end)",
      "%(subject)",
      "%(objectname:short)",
    ].join("%09");
    const execGitImpl = createExecMock({
      [`${root}::for-each-ref --format=${tagFmt} --sort=-creatordate refs/tags`]: { stdout: "", stderr: "" },
      [`${root}::ls-remote --tags origin`]: { stdout: "", stderr: "" },
    });
    const manager = new GitManager({ execGitImpl });

    const result = await manager.listTags({ id: "ws-1", cwd: root });

    expect(result.ok).toBe(true);
    expect(result.tags).toEqual([]);
  });

  test("createTag creates annotated tag with message", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const manager = new GitManager({ execGitImpl });

    const result = await manager.createTag({ id: "ws-1", cwd: root }, { tagName: "v2.0.0", message: "Release 2.0" });

    expect(result.ok).toBe(true);
    expect(result.summary).toContain("v2.0.0");
    expect(execGitImpl).toHaveBeenCalledWith(root, ["tag", "-a", "v2.0.0", "-m", "Release 2.0"]);
  });

  test("createTag creates lightweight tag without message", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const manager = new GitManager({ execGitImpl });

    const result = await manager.createTag({ id: "ws-1", cwd: root }, { tagName: "v2.0.0" });

    expect(result.ok).toBe(true);
    expect(execGitImpl).toHaveBeenCalledWith(root, ["tag", "v2.0.0"]);
  });

  test("createTag rejects empty tag name", async () => {
    const manager = new GitManager({ execGitImpl: vi.fn() });
    const result = await manager.createTag({ id: "ws-1", cwd: "/tmp" }, { tagName: "" });
    expect(result.ok).toBe(false);
    expect(result.summary).toContain("required");
  });

  test("deleteTag deletes local tag", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "Deleted tag 'v1.0.0'\n", stderr: "" });
    const manager = new GitManager({ execGitImpl });
    manager.inspectWorkspace = vi.fn().mockResolvedValue({
      available: true,
      rootPath: root,
      branch: "main",
      dirty: false,
      operationState: { kind: "idle", inProgress: false, conflicts: [] },
    });

    const result = await manager.deleteTag({ id: "ws-1", cwd: root }, { tagName: "v1.0.0" });

    expect(result.ok).toBe(true);
    expect(execGitImpl).toHaveBeenCalledWith(root, ["tag", "-d", "v1.0.0"]);
  });

  test("pushTag pushes tag to origin with auth and audit", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "To origin\n * [new tag] v1.0.0\n" });
    const auditLogStore = { logEntry: vi.fn() };
    const manager = new GitManager({ execGitImpl, auditLogStore });
    manager.inspectWorkspace = vi.fn().mockResolvedValue({
      available: true,
      branch: "main",
      dirty: false,
      operationState: { kind: "idle", inProgress: false, conflicts: [] },
    });

    const connection = { id: "gh-1", login: "", currentUserLogin: "user", provider: "github" };
    const result = await manager.pushTag({ id: "ws-1", cwd: root }, { tagName: "v1.0.0", connection });

    expect(result.ok).toBe(true);
    expect(result.summary).toContain("Push tag v1.0.0");
    expect(auditLogStore.logEntry).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "gitPush-tag", category: "write", resourceType: "git", resourceId: "ws-1" }),
    );
  });

  test("pushAllTags pushes all tags to origin", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const manager = new GitManager({ execGitImpl });
    manager.inspectWorkspace = vi.fn().mockResolvedValue({
      available: true,
      branch: "main",
      dirty: false,
      operationState: { kind: "idle", inProgress: false, conflicts: [] },
    });

    const result = await manager.pushAllTags({ id: "ws-1", cwd: root }, {});

    expect(result.ok).toBe(true);
  });

  test("deleteRemoteTag deletes tag from remote with audit", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const auditLogStore = { logEntry: vi.fn() };
    const manager = new GitManager({ execGitImpl, auditLogStore });
    manager.inspectWorkspace = vi.fn().mockResolvedValue({
      available: true,
      branch: "main",
      dirty: false,
      operationState: { kind: "idle", inProgress: false, conflicts: [] },
    });

    const connection = { id: "gh-1", provider: "github" };
    const result = await manager.deleteRemoteTag({ id: "ws-1", cwd: root }, { tagName: "v1.0.0", connection });

    expect(result.ok).toBe(true);
    expect(result.summary).toContain("Delete remote tag v1.0.0");
    expect(auditLogStore.logEntry).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "gitDelete-remote-tag", category: "write" }),
    );
  });

  test("deleteTag fails gracefully on git error", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockRejectedValue({ stdout: "", stderr: "error: tag 'v1.0.0' not found." });
    const manager = new GitManager({ execGitImpl });

    const result = await manager.deleteTag({ id: "ws-1", cwd: root }, { tagName: "v1.0.0" });

    expect(result.ok).toBe(false);
    expect(result.summary).toContain("tag 'v1.0.0' not found");
  });
});
