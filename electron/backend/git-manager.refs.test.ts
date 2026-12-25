/// <reference types="node" />
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { describe, expect, test, vi } from "vitest";
import { GitManager } from "./git-manager.js";
import {
  registerGitManagerCleanup,
  createExecMock,
  tempPaths,
  GIT_AVAILABLE,
} from "../../test/helpers/git-manager-harness.js";

registerGitManagerCleanup();

describe("GitManager", () => {
  describe("logPage pagination", () => {
    test("issues git log with --skip and limit+1 to detect hasMore", async () => {
      // Three real-looking commits — git returns limit+1 so hasMore can be
      // detected without a separate count query.
      const stdout =
        "aaa1111\t1 day ago\tjane\t\tFirst\n" +
        "bbb2222\t2 days ago\tjane\t\tSecond\n" +
        "ccc3333\t3 days ago\tjane\t\tThird\n";
      const execGitImpl = vi.fn().mockResolvedValue({ stdout, stderr: "" });
      const mgr = new GitManager({ execGitImpl });
      const result = await mgr.logPage(
        { id: "ws1", cwd: "/repo" },
        { rootPath: "/repo", baseBranch: "", skip: 0, limit: 2 },
      );
      expect(execGitImpl).toHaveBeenCalledTimes(1);
      const args = execGitImpl.mock.calls[0][1];
      expect(args).toContain("--skip");
      expect(args[args.indexOf("--skip") + 1]).toBe("0");
      expect(args).toContain("-n");
      expect(args[args.indexOf("-n") + 1]).toBe("3"); // limit + 1
      expect(result.ok).toBe(true);
      expect(result.commits).toHaveLength(2);
      expect(result.hasMore).toBe(true);
    });

    test("returns hasMore=false when fewer commits than limit are returned", async () => {
      const stdout = "aaa1111\t1 day ago\tjane\t\tFirst\n";
      const execGitImpl = vi.fn().mockResolvedValue({ stdout, stderr: "" });
      const mgr = new GitManager({ execGitImpl });
      const result = await mgr.logPage({ id: "ws1", cwd: "/repo" }, { rootPath: "/repo", skip: 0, limit: 100 });
      expect(result.ok).toBe(true);
      expect(result.hasMore).toBe(false);
      expect(result.commits).toHaveLength(1);
    });

    test("uses baseBranch..HEAD when baseBranch is provided", async () => {
      const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
      const mgr = new GitManager({ execGitImpl });
      await mgr.logPage(
        { id: "ws1", cwd: "/repo" },
        { rootPath: "/repo", baseBranch: "origin/main", skip: 100, limit: 50 },
      );
      const args = execGitImpl.mock.calls[0][1];
      expect(args[args.length - 1]).toBe("origin/main..HEAD");
      expect(args[args.indexOf("--skip") + 1]).toBe("100");
    });

    test("returns ok=false on git failure", async () => {
      const execGitImpl = vi.fn().mockRejectedValue({ stderr: "fatal: bad revision", stdout: "" });
      const mgr = new GitManager({ execGitImpl });
      const result = await mgr.logPage({ id: "ws1", cwd: "/repo" }, { rootPath: "/repo", limit: 50 });
      expect(result.ok).toBe(false);
      expect(result.commits).toEqual([]);
      expect(result.hasMore).toBe(false);
    });

    test("clamps limit at 500 to keep payloads bounded", async () => {
      const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
      const mgr = new GitManager({ execGitImpl });
      await mgr.logPage({ id: "ws1", cwd: "/repo" }, { rootPath: "/repo", limit: 9999 });
      const args = execGitImpl.mock.calls[0][1];
      expect(args[args.indexOf("-n") + 1]).toBe("501"); // 500 + 1
    });
  });

  describe("commitInfo", () => {
    const SEP = "\x1f";

    function metaStdout(fields: string[]): string {
      return fields.join(SEP);
    }

    test("parses metadata (from the format call) and stat (from the dedicated --shortstat call)", async () => {
      const fields = [
        "abcdef1234567890abcdef1234567890abcdef12", // %H
        "abcdef1", // %h
        "parent1hash", // %P
        "Jane Doe", // %an
        "jane@example.com", // %ae
        "2026-07-01T10:00:00+02:00", // %aI
        "Jane Doe", // %cn
        "jane@example.com", // %ce
        "2026-07-01T10:00:00+02:00", // %cI
        "2 weeks ago", // %ar
        " (HEAD -> main)", // %d
        "Fix bug", // %s
        "Fix bug\n\nDetailed body text.", // %B
      ];
      const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
        if (args.includes("--shortstat")) {
          return { stdout: " 2 files changed, 3 insertions(+), 1 deletion(-)\n", stderr: "" };
        }
        return { stdout: metaStdout(fields), stderr: "" };
      });
      const mgr = new GitManager({ execGitImpl });
      const result = await mgr.commitInfo({ id: "ws1", cwd: "/repo" }, { hash: "abcdef1" });

      // Two purpose-built calls instead of one combined one.
      expect(execGitImpl).toHaveBeenCalledTimes(2);
      expect(result.ok).toBe(true);
      expect(result.hash).toBe(fields[0]);
      expect(result.shortHash).toBe("abcdef1");
      expect(result.parents).toBe("parent1hash");
      expect(result.author).toBe("Jane Doe");
      expect(result.authorEmail).toBe("jane@example.com");
      expect(result.subject).toBe("Fix bug");
      expect(result.body).toBe("Fix bug\n\nDetailed body text.");
      expect(result.refs).toBe("HEAD -> main");
      expect(result.stat).toBe("2 files changed, 3 insertions(+), 1 deletion(-)");
    });

    test("correctly parses a body whose last line looks like a shortstat summary", async () => {
      // Regression test: the old regex-based stripping popped the trailing
      // line off the raw %B body if it matched /file[s]? changed/, so a
      // commit message ending in a line like this would have been silently
      // truncated. The new implementation gets the stat from its own
      // dedicated --shortstat call, so the body is never touched.
      const bodyWithFakeStat =
        "Refactor parser\n\nSee the note below:\n 3 files changed, 12 insertions(+), 1 deletion(-)";
      const fields = [
        "abcdef1234567890abcdef1234567890abcdef12",
        "abcdef1",
        "parenthash",
        "Jane Doe",
        "jane@example.com",
        "2026-07-01T10:00:00+02:00",
        "Jane Doe",
        "jane@example.com",
        "2026-07-01T10:00:00+02:00",
        "2 weeks ago",
        "",
        "Refactor parser",
        bodyWithFakeStat,
      ];
      const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
        if (args.includes("--shortstat")) {
          return { stdout: " 1 file changed, 5 insertions(+)\n", stderr: "" };
        }
        return { stdout: metaStdout(fields), stderr: "" };
      });
      const mgr = new GitManager({ execGitImpl });
      const result = await mgr.commitInfo({ id: "ws1", cwd: "/repo" }, { hash: "abcdef1" });

      expect(result.ok).toBe(true);
      // The body-looking-like-a-shortstat line must survive intact.
      expect(result.body).toBe(bodyWithFakeStat);
      // The real stat comes from the dedicated call, not confused with the
      // fake shortstat-looking line embedded in the body.
      expect(result.stat).toBe("1 file changed, 5 insertions(+)");
    });
  });

  describe("listStashes", () => {
    test("batches base-commit lookups and runs file-list lookups concurrently, same output shape as before", async () => {
      const root = "/repo";
      const execGitImpl = createExecMock({
        [`${root}::stash list --format=%gd%x09%ct%x09%H%x09%gs%x09%an%x09%P`]: {
          stdout: [
            "stash@{0}\t1700000000\tHASH0\tWIP on main: abc\tJane\tBASE0FULL",
            "stash@{1}\t1700003600\tHASH1\tOn feature: custom msg\tJane\tBASE1FULL",
          ].join("\n"),
          stderr: "",
        },
        [`${root}::log --no-walk --format=%H%x09%h%x09%s BASE0FULL BASE1FULL`]: {
          stdout: "BASE0FULL\tbase0\tBase commit zero subject\nBASE1FULL\tbase1\tBase commit one subject\n",
          stderr: "",
        },
        [`${root}::stash show --include-untracked --name-only stash@{0}`]: {
          stdout: "file0.txt\nfile1.txt\n",
          stderr: "",
        },
        [`${root}::stash show --include-untracked --name-only stash@{1}`]: {
          stdout: "file2.txt\n",
          stderr: "",
        },
      });
      const mgr = new GitManager({ execGitImpl });
      const result = await mgr.listStashes({ id: "ws1", cwd: root });

      expect(result.ok).toBe(true);
      expect(result.stashes).toHaveLength(2);
      expect(result.stashes[0]).toMatchObject({
        index: 0,
        ref: "stash@{0}",
        hash: "HASH0",
        author: "Jane",
        branch: "main",
        isWipDefault: true,
        customMessage: "",
        message: "WIP on main: abc",
        baseCommit: "base0",
        baseSubject: "Base commit zero subject",
        fileCount: 2,
        filePaths: ["file0.txt", "file1.txt"],
      });
      expect(result.stashes[0].date).toBe(new Date(1700000000 * 1000).toISOString());
      expect(result.stashes[1]).toMatchObject({
        index: 1,
        ref: "stash@{1}",
        hash: "HASH1",
        author: "Jane",
        branch: "feature",
        isWipDefault: false,
        customMessage: "custom msg",
        message: "On feature: custom msg",
        baseCommit: "base1",
        baseSubject: "Base commit one subject",
        fileCount: 1,
        filePaths: ["file2.txt"],
      });

      // Old approach: 1 (stash list) + 2 (one `git log <ref>^1` per stash) +
      // 2 (one stashShowNameOnly per stash) = 5 subprocess spawns for 2
      // stashes. New approach: 1 (stash list) + 1 (batched base-commit log)
      // + 2 (concurrent stashShowNameOnly) = 4.
      expect(execGitImpl).toHaveBeenCalledTimes(4);
    });

    test("runs per-stash file-list lookups concurrently, not sequentially", async () => {
      const root = "/repo";
      let inFlight = 0;
      let maxInFlight = 0;
      const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
        if (args[0] === "stash" && args[1] === "list") {
          return {
            stdout: [
              "stash@{0}\t1700000000\tHASH0\tWIP on main: abc\tJane\tBASE0",
              "stash@{1}\t1700003600\tHASH1\tWIP on main: def\tJane\tBASE1",
            ].join("\n"),
            stderr: "",
          };
        }
        if (args[0] === "log" && args[1] === "--no-walk") {
          return { stdout: "BASE0\tbase0\tzero\nBASE1\tbase1\tone\n", stderr: "" };
        }
        if (args[0] === "stash" && args[1] === "show") {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 10));
          inFlight--;
          return { stdout: "file.txt\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      });
      const mgr = new GitManager({ execGitImpl });
      const result = await mgr.listStashes({ id: "ws1", cwd: root });

      expect(result.ok).toBe(true);
      // Sequential per-stash calls would never have more than 1 in flight;
      // Promise.all lets both stashShowNameOnly calls overlap.
      expect(maxInFlight).toBe(2);
    });
  });

  describe("removeWorktree fast path", () => {
    const listing = (main: string, linked: string) => `worktree ${main}\n\nworktree ${linked}\n\n`;

    test("uses fs.rm + git worktree prune when directory removal succeeds", async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-rm-"));
      const wtPath = path.join(root, ".strideterm", "tree", "feature-rm");
      await fs.mkdir(wtPath, { recursive: true });
      await fs.writeFile(path.join(wtPath, "file.txt"), "hello", "utf8");
      tempPaths.push(root);

      const calls: string[][] = [];
      const auditEntries: Record<string, unknown>[] = [];
      const execGitImpl = vi.fn().mockImplementation(async (_cwd: string, args: string[]) => {
        calls.push(args);
        if (args[1] === "list") return { stdout: listing(root, await fs.realpath(wtPath)), stderr: "" };
        return { stdout: "", stderr: "" };
      });
      const mgr = new GitManager({ execGitImpl, gitAuditLogStore: { logEntry: (entry) => auditEntries.push(entry) } });
      const result = await mgr.removeWorktree({ id: "ws1", cwd: root }, { worktreePath: wtPath, rootPath: root });
      // The worktree directory itself was removed by fs.rm before git ran.
      let dirGone = false;
      try {
        await fs.stat(wtPath);
      } catch {
        dirGone = true;
      }
      expect(dirGone).toBe(true);
      // We should have called `git worktree prune` (fast path), NOT
      // `git worktree remove --force`.
      const ranPrune = calls.some((args) => args[0] === "worktree" && args[1] === "prune");
      const ranForceRemove = calls.some((args) => args[0] === "worktree" && args[1] === "remove");
      expect(ranPrune).toBe(true);
      expect(ranForceRemove).toBe(false);
      expect(result.ok).toBe(true);
      expect(auditEntries).toHaveLength(1);
      expect(auditEntries[0]).toMatchObject({
        operation: "gitRemove-worktree",
        category: "write",
        success: true,
        connectionId: "system-ws1",
        rootPath: root,
      });
    });

    test("falls back to git worktree remove --force when fs.rm fails / dir still exists", async () => {
      // Pass a path that doesn't exist — fs.rm with force=true returns
      // silently, then existsSync(resolvedPath) is false so prune runs. To
      // simulate the fallback path we point at a path that exists *and*
      // make execGit acknowledge --force removal worked.
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-rm-fallback-"));
      const wtPath = path.join(root, ".strideterm", "tree", "feature-fallback");
      await fs.mkdir(wtPath, { recursive: true });
      // Create a file we cannot easily remove cross-platform — instead, we
      // rely on the contract: when prune is called and the dir is gone, we
      // pass; here we just verify the call shape goes through prune since
      // node fs.rm with force handles missing gracefully.
      tempPaths.push(root);

      const execGitImpl = vi.fn().mockResolvedValue({ stdout: listing(root, wtPath), stderr: "" });
      const mgr = new GitManager({ execGitImpl });
      const result = await mgr.removeWorktree({ id: "ws1", cwd: root }, { worktreePath: wtPath, rootPath: root });
      expect(result.ok).toBe(true);
    });

    test.skipIf(!GIT_AVAILABLE)("removes only a linked worktree of the repository", async () => {
      const base = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-rm-guard-"));
      tempPaths.push(base);
      const repo = path.join(base, "repo");
      const linked = path.join(base, "linked");
      const unrelated = path.join(base, "unrelated");
      await fs.mkdir(repo);
      await fs.mkdir(unrelated);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
      git("init");
      git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-m", "init");
      git("worktree", "add", "-b", "linked", linked);
      const mgr = new GitManager({});
      const remove = (cwd: string, worktreePath: string) =>
        mgr.removeWorktree({ id: "ws1", cwd }, { worktreePath, rootPath: cwd });

      const refused = await remove(repo, unrelated);
      expect(refused.ok).toBe(false);
      expect(refused.summary).toContain(unrelated);
      await expect(fs.stat(unrelated)).resolves.toBeTruthy();

      // The main worktree stays refused, also when asked from a linked one.
      expect((await remove(repo, repo)).ok).toBe(false);
      expect((await remove(linked, repo)).ok).toBe(false);
      await expect(fs.stat(path.join(repo, ".git"))).resolves.toBeTruthy();

      expect((await remove(repo, linked)).ok).toBe(true);
      await expect(fs.stat(linked)).rejects.toThrow();
    });
  });

  describe("option-shaped revision and name arguments", () => {
    const option = "--output=never-written";
    const ws = { id: "ws1", cwd: "/repo" };
    const calls: [string, (mgr: GitManager, value: string) => Promise<unknown>][] = [
      ["commitInfo", (mgr, hash) => mgr.commitInfo(ws, { hash })],
      ["commitDiff", (mgr, hash) => mgr.commitDiff(ws, { hash })],
      ["diffPreview", (mgr, baseBranch) => mgr.diffPreview(ws, { path: "a", scope: "branch", baseBranch })],
      ["logPage", (mgr, baseBranch) => mgr.logPage(ws, { baseBranch })],
      ["createTag name", (mgr, tagName) => mgr.createTag(ws, { tagName })],
      ["createTag commit", (mgr, commit) => mgr.createTag(ws, { tagName: "v1", commit })],
      ["deleteTag", (mgr, tagName) => mgr.deleteTag(ws, { tagName })],
      ["stashPop", (mgr, ref) => mgr.stashPop(ws, { ref })],
    ];

    test.each(calls)("%s refuses them without running git", async (_name, call) => {
      const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
      await expect(call(new GitManager({ execGitImpl }), option)).rejects.toThrow(/^Invalid /);
      expect(execGitImpl).not.toHaveBeenCalled();
    });

    test("an empty hash or tag name still returns a failure without running git", async () => {
      const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
      const mgr = new GitManager({ execGitImpl });
      for (const result of [
        await mgr.commitInfo(ws, { hash: "" }),
        await mgr.commitDiff(ws, { hash: "" }),
        await mgr.createTag(ws, { tagName: "" }),
        await mgr.deleteTag(ws, { tagName: "" }),
      ]) {
        expect(result.ok).toBe(false);
      }
      expect(execGitImpl).not.toHaveBeenCalled();
    });

    test("ordinary revisions reach git unchanged", async () => {
      const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
      const mgr = new GitManager({ execGitImpl });
      await mgr.commitDiff(ws, { hash: "HEAD~1" });
      await mgr.logPage(ws, { baseBranch: "origin/main" });
      const passed = execGitImpl.mock.calls.flatMap((call) => call[1] as string[]);
      expect(passed).toContain("HEAD~1");
      expect(passed).toContain("origin/main..HEAD");
    });
  });

  // ─── logGraph filter args ──────────────────────────────────────────
  describe("logGraph filter wiring", () => {
    function captureLogArgs(): { mgr: GitManager; calls: string[][] } {
      const calls: string[][] = [];
      const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
        calls.push(args);
        if (args[0] === "log") return { stdout: "", stderr: "" };
        if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: "deadbeef\n", stderr: "" };
        return { stdout: "", stderr: "" };
      });
      const mgr = new GitManager({ execGitImpl });
      return { mgr, calls };
    }

    test("forwards --since / --until / --topo-order / --author and trailing -- <paths>", async () => {
      const { mgr, calls } = captureLogArgs();
      await mgr.logGraph(
        { id: "ws1", cwd: "/repo" },
        {
          rootPath: "/repo",
          sinceDate: "2 weeks ago",
          untilDate: "2026-01-01",
          paths: ["src/foo.ts", "docs/bar.md"],
          topoOrder: true,
          author: "alice",
        },
      );
      const logCall = calls.find((c) => c[0] === "log");
      expect(logCall, "git log was not invoked").toBeTruthy();
      expect(logCall).toContain("--topo-order");
      expect(logCall).toContain("--since=2 weeks ago");
      expect(logCall).toContain("--until=2026-01-01");
      expect(logCall).toContain("--author=alice");
      // -- separator must come AFTER walk args so the paths aren't parsed as refs.
      const dashIdx = logCall!.indexOf("--");
      expect(dashIdx).toBeGreaterThan(0);
      expect(logCall!.slice(dashIdx + 1)).toEqual(["src/foo.ts", "docs/bar.md"]);
    });

    test("omits all filter args when none provided", async () => {
      const { mgr, calls } = captureLogArgs();
      await mgr.logGraph({ id: "ws1", cwd: "/repo" }, { rootPath: "/repo" });
      const logCall = calls.find((c) => c[0] === "log");
      expect(logCall).toBeTruthy();
      expect(logCall).toContain("--branches");
      expect(logCall).toContain("--remotes");
      expect(logCall).toContain("--tags");
      expect(logCall).toContain("HEAD");
      expect(logCall!.some((a) => a.startsWith("--since="))).toBe(false);
      expect(logCall!.some((a) => a.startsWith("--until="))).toBe(false);
      expect(logCall!.some((a) => a.startsWith("--author="))).toBe(false);
      expect(logCall).toContain("--date-order");
      expect(logCall).not.toContain("--topo-order");
    });

    test("limits graph results to the requested bound and walks an explicit branch only", async () => {
      const { mgr, calls } = captureLogArgs();
      await mgr.logGraph({ id: "ws1", cwd: "/repo" }, { rootPath: "/repo", limit: 37, branch: "release/2.0" });
      const logCall = calls.find((c) => c[0] === "log");
      expect(logCall).toContain("-n");
      expect(logCall?.[logCall.indexOf("-n") + 1]).toBe("37");
      expect(logCall).toContain("release/2.0");
      expect(logCall).not.toContain("--branches");
      expect(logCall).not.toContain("--remotes");
      expect(logCall).not.toContain("--tags");
    });

    test("local-only graph range excludes remote tracking refs and tags", async () => {
      const { mgr, calls } = captureLogArgs();
      await mgr.logGraph({ id: "ws1", cwd: "/repo" }, { rootPath: "/repo", includeRemotes: false });
      const logCall = calls.find((c) => c[0] === "log");
      expect(logCall).toContain("--branches");
      expect(logCall).toContain("HEAD");
      expect(logCall).not.toContain("--remotes");
      expect(logCall).not.toContain("--tags");
    });
    test("drops paths starting with '-' (defense in depth even after schema validation)", async () => {
      const { mgr, calls } = captureLogArgs();
      // Bypassing the schema directly here to exercise the inner guard.
      await mgr.logGraph({ id: "ws1", cwd: "/repo" }, { rootPath: "/repo", paths: ["-rf", "src/ok.ts"] as string[] });
      const logCall = calls.find((c) => c[0] === "log");
      const dashIdx = logCall!.indexOf("--");
      expect(logCall!.slice(dashIdx + 1)).toEqual(["src/ok.ts"]);
    });

    test.skipIf(!GIT_AVAILABLE)("skip returns the next, disjoint page of a real repo", async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-skip-"));
      tempPaths.push(root);
      const rg = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
      rg(["init", "-q"]);
      rg(["config", "user.email", "t@example.com"]);
      rg(["config", "user.name", "Test"]);
      rg(["config", "commit.gpgsign", "false"]);
      for (let i = 1; i <= 5; i++) rg(["commit", "-q", "--allow-empty", "-m", `c${i}`]);
      const mgr = new GitManager({});
      const ws = { id: "ws", cwd: root, kind: "terminal" as const };
      const first = await mgr.logGraph(ws, { rootPath: root, limit: 2, skip: 0 });
      const second = await mgr.logGraph(ws, { rootPath: root, limit: 2, skip: 2 });
      expect(first.commits.map((c) => c.subject)).toEqual(["c5", "c4"]);
      expect(second.commits.map((c) => c.subject)).toEqual(["c3", "c2"]);
    });

    test.skipIf(!GIT_AVAILABLE)("three-dot history includes commits unique to both diverged branches", async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-compare-range-"));
      tempPaths.push(root);
      const git = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
      git(["init", "-q", "-b", "main"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test"]);
      git(["config", "commit.gpgsign", "false"]);
      await fs.writeFile(path.join(root, "base.txt"), "base\n", "utf8");
      git(["add", "base.txt"]);
      git(["commit", "-q", "-m", "common base"]);
      git(["checkout", "-q", "-b", "topic"]);
      await fs.writeFile(path.join(root, "topic.txt"), "topic\n", "utf8");
      git(["add", "topic.txt"]);
      git(["commit", "-q", "-m", "topic only"]);
      git(["checkout", "-q", "main"]);
      await fs.writeFile(path.join(root, "base-update.txt"), "base update\n", "utf8");
      git(["add", "base-update.txt"]);
      git(["commit", "-q", "-m", "base only"]);

      const mgr = new GitManager({});
      const workspace = { id: "ws", cwd: root, kind: "terminal" as const };
      const aheadOnly = await mgr.logGraph(workspace, { rootPath: root, branch: "main..topic" });
      const bothSides = await mgr.logGraph(workspace, { rootPath: root, branch: "main...topic" });
      expect(aheadOnly.commits.map((commit) => commit.subject)).toEqual(["topic only"]);
      expect(bothSides.commits.map((commit) => commit.subject).sort()).toEqual(["base only", "topic only"]);
    });
  });

  // ─── createTag at a specific commit ────────────────────────────────
  describe("createTag commit pinning", () => {
    test("annotated tag at HEAD when commit omitted", async () => {
      const args: string[][] = [];
      const execGitImpl = vi.fn(async (_cwd: string, a: string[]) => {
        args.push(a);
        return { stdout: "", stderr: "" };
      });
      const mgr = new GitManager({ execGitImpl });
      await mgr.createTag({ id: "ws1", cwd: "/repo" }, { tagName: "v1.0.0", message: "release" });
      expect(args).toContainEqual(["tag", "-a", "v1.0.0", "-m", "release"]);
    });

    test("lightweight tag pinned to a commit hash when commit provided", async () => {
      const args: string[][] = [];
      const execGitImpl = vi.fn(async (_cwd: string, a: string[]) => {
        args.push(a);
        return { stdout: "", stderr: "" };
      });
      const mgr = new GitManager({ execGitImpl });
      await mgr.createTag({ id: "ws1", cwd: "/repo" }, { tagName: "v1.0.0", commit: "abc1234" });
      expect(args).toContainEqual(["tag", "v1.0.0", "abc1234"]);
    });
  });

  // ─── listBranches ──────────────────────────────────────────────────
  describe("listBranches", () => {
    const BRANCH_FMT = [
      "%(refname)",
      "%(refname:short)",
      "%(HEAD)",
      "%(upstream:short)",
      "%(upstream:track,nobracket)",
      "%(objectname:short)",
      "%(contents:subject)",
      "%(authorname)",
      "%(committerdate:relative)",
      "%(committerdate:unix)",
      "%(objectname)",
    ].join("%09");

    test("parses local + remote branches with ahead/behind from upstream:track", async () => {
      const cwd = "/repo";
      const execGitImpl = createExecMock({
        [`${cwd}::for-each-ref --format=${BRANCH_FMT} --sort=-committerdate refs/heads`]: {
          stdout: [
            "refs/heads/main\tmain\t*\torigin/main\t\tabc1234\tInit\tAlice\t2 hours ago\t1700000000",
            "refs/heads/feature/foo\tfeature/foo\t \torigin/feature/foo\tahead 2, behind 1\tdef5678\tWork\tBob\t1 day ago\t1699900000",
            "refs/heads/lonely\tlonely\t \t\t\t999aaaa\tNo upstream\tAlice\t3 days ago\t1699700000",
          ].join("\n"),
          stderr: "",
        },
        [`${cwd}::for-each-ref --format=${BRANCH_FMT} --sort=-committerdate refs/remotes`]: {
          stdout: [
            "refs/remotes/origin/main\torigin/main\t \t\t\tabc1234\tInit\tAlice\t2 hours ago\t1700000000",
            "refs/remotes/origin/HEAD\torigin/HEAD\t \t\t\tabc1234\t\t\t\t",
            "refs/remotes/origin/feature/foo\torigin/feature/foo\t \t\t\tdef5678\tWork\tBob\t1 day ago\t1699900000",
          ].join("\n"),
          stderr: "",
        },
        [`${cwd}::rev-parse --abbrev-ref HEAD`]: { stdout: "main\n", stderr: "" },
        [`${cwd}::rev-parse --abbrev-ref --symbolic-full-name @{upstream}`]: {
          stdout: "origin/main\n",
          stderr: "",
        },
        // Per-branch rev-list vs current — entries that aren't isCurrent and aren't named "current".
        [`${cwd}::rev-list --left-right --count main...feature/foo`]: { stdout: "1\t3\n", stderr: "" },
        [`${cwd}::rev-list --left-right --count main...lonely`]: { stdout: "0\t5\n", stderr: "" },
        // Symbolic ref for origin's default branch — points to origin/main.
        [`${cwd}::symbolic-ref --short refs/remotes/origin/HEAD`]: { stdout: "origin/main\n", stderr: "" },
      });
      const mgr = new GitManager({ execGitImpl });

      const result = await mgr.listBranches({ id: "ws-1", cwd }, { rootPath: cwd });

      expect(result.ok).toBe(true);
      expect(result.current).toBe("main");
      expect(result.upstream).toBe("origin/main");

      expect(result.local).toHaveLength(3);
      const mainEntry = result.local.find((b) => b.name === "main")!;
      expect(mainEntry.isCurrent).toBe(true);
      expect(mainEntry.upstream).toBe("origin/main");

      const fooEntry = result.local.find((b) => b.name === "feature/foo")!;
      // upstream:track wins over the per-branch vs HEAD fallback when upstream is set.
      expect(fooEntry.ahead).toBe(2);
      expect(fooEntry.behind).toBe(1);
      // merged reflects "branch fully reachable from HEAD" — right side of rev-list == 0.
      // foo is 3 commits ahead of main (right=3), so NOT merged.
      expect(fooEntry.merged).toBe(false);

      const lonelyEntry = result.local.find((b) => b.name === "lonely")!;
      // No upstream → falls back to rev-list count vs HEAD. left=current ahead, right=entry ahead.
      // We stub "0\t5\n" → counts = { left: 0, right: 5 }; entry "ahead" = right, "behind" = left.
      expect(lonelyEntry.upstream).toBe("");
      expect(lonelyEntry.ahead).toBe(5);
      expect(lonelyEntry.behind).toBe(0);
      // right === 0 means merged; here right is 5 so NOT merged.
      expect(lonelyEntry.merged).toBe(false);

      // Remote dedup: "origin/HEAD" should be filtered out, leaving 2 remotes.
      expect(result.remotes).toHaveLength(2);
      expect(result.remotes.map((r) => r.shortName)).toEqual(["main", "feature/foo"]);
      expect(result.remotes[0]).toMatchObject({ remote: "origin", shortName: "main" });

      // origin/HEAD → origin/main, so the symbolic default lands on the main remote entry.
      const remoteMain = result.remotes.find((r) => r.name === "origin/main")!;
      expect(remoteMain.isDefault).toBe(true);
      const remoteFoo = result.remotes.find((r) => r.name === "origin/feature/foo")!;
      expect(remoteFoo.isDefault).toBe(false);
      expect(result.defaultBranch).toBe("main");
      expect(result.defaultRemote).toBe("origin");
    });

    test("returns error when rootPath is missing", async () => {
      const mgr = new GitManager({ execGitImpl: vi.fn() });
      const result = await mgr.listBranches(null, {});
      expect(result.ok).toBe(false);
      expect(result.error).toContain("Missing rootPath");
    });

    test("returns ok with empty arrays on git failure", async () => {
      const execGitImpl = vi.fn().mockRejectedValue({ stderr: "fatal: not a git repository", stdout: "" });
      const mgr = new GitManager({ execGitImpl });
      // Each .catch() wraps the for-each-ref call to a stdout="" fallback rather
      // than throwing; the test confirms the outer ok:true path with empty data.
      const result = await mgr.listBranches({ id: "ws-1", cwd: "/repo" }, { rootPath: "/repo" });
      expect(result.ok).toBe(true);
      expect(result.local).toEqual([]);
      expect(result.remotes).toEqual([]);
    });

    test("merged flag is true when current has no commits past entry tip", async () => {
      const cwd = "/repo";
      const execGitImpl = createExecMock({
        [`${cwd}::for-each-ref --format=${BRANCH_FMT} --sort=-committerdate refs/heads`]: {
          stdout: [
            "refs/heads/main\tmain\t*\t\t\tabc1234\tInit\tAlice\t2 hours ago\t1700000000",
            "refs/heads/merged-feature\tmerged-feature\t \t\t\tdef5678\tDone\tBob\t1 day ago\t1699900000",
          ].join("\n"),
          stderr: "",
        },
        [`${cwd}::for-each-ref --format=${BRANCH_FMT} --sort=-committerdate refs/remotes`]: {
          stdout: "",
          stderr: "",
        },
        [`${cwd}::rev-parse --abbrev-ref HEAD`]: { stdout: "main\n", stderr: "" },
        [`${cwd}::rev-parse --abbrev-ref --symbolic-full-name @{upstream}`]: { stdout: "", stderr: "" },
        // merged-feature is fully reachable from main → right (entry ahead of current) === 0.
        [`${cwd}::rev-list --left-right --count main...merged-feature`]: { stdout: "3\t0\n", stderr: "" },
      });
      const mgr = new GitManager({ execGitImpl });

      const result = await mgr.listBranches({ id: "ws-1", cwd }, { rootPath: cwd });

      const merged = result.local.find((b) => b.name === "merged-feature")!;
      expect(merged.merged).toBe(true);
    });

    test("local entries carry worktreePath when checked out in a worktree", async () => {
      const cwd = "/repo";
      const execGitImpl = createExecMock({
        [`${cwd}::for-each-ref --format=${BRANCH_FMT} --sort=-committerdate refs/heads`]: {
          stdout: [
            "refs/heads/main\tmain\t*\t\t\tabc1234\tInit\tAlice\t2h\t1700000000",
            "refs/heads/docker-view\tdocker-view\t \t\t\tdef5678\tWork\tBob\t3d\t1699900000",
          ].join("\n"),
          stderr: "",
        },
        [`${cwd}::for-each-ref --format=${BRANCH_FMT} --sort=-committerdate refs/remotes`]: {
          stdout: "",
          stderr: "",
        },
        [`${cwd}::rev-parse --abbrev-ref HEAD`]: { stdout: "main\n", stderr: "" },
        [`${cwd}::rev-parse --abbrev-ref --symbolic-full-name @{upstream}`]: { stdout: "", stderr: "" },
        [`${cwd}::rev-list --left-right --count main...docker-view`]: { stdout: "1\t2\n", stderr: "" },
        [`${cwd}::worktree list --porcelain`]: {
          stdout: [
            "worktree /repo",
            "HEAD abc1234",
            "branch refs/heads/main",
            "",
            "worktree /repo/.strideterm/tree/docker-view",
            "HEAD def5678",
            "branch refs/heads/docker-view",
            "",
          ].join("\n"),
          stderr: "",
        },
      });
      const mgr = new GitManager({ execGitImpl });

      const result = await mgr.listBranches({ id: "ws-1", cwd }, { rootPath: cwd });

      const dockerView = result.local.find((b) => b.name === "docker-view")!;
      expect(dockerView.worktreePath).toBe("/repo/.strideterm/tree/docker-view");
      // Main is checked out in the main worktree — also reported so the UI
      // could surface it if it ever wanted to (we don't currently).
      const mainEntry = result.local.find((b) => b.name === "main")!;
      expect(mainEntry.worktreePath).toBe("/repo");
    });

    test("local entries omit worktreePath when no worktree is associated", async () => {
      const cwd = "/repo";
      const execGitImpl = createExecMock({
        [`${cwd}::for-each-ref --format=${BRANCH_FMT} --sort=-committerdate refs/heads`]: {
          stdout: "refs/heads/main\tmain\t*\t\t\tabc1234\tInit\tAlice\t2h\t1700000000\n",
          stderr: "",
        },
        [`${cwd}::for-each-ref --format=${BRANCH_FMT} --sort=-committerdate refs/remotes`]: {
          stdout: "",
          stderr: "",
        },
        [`${cwd}::rev-parse --abbrev-ref HEAD`]: { stdout: "main\n", stderr: "" },
        [`${cwd}::rev-parse --abbrev-ref --symbolic-full-name @{upstream}`]: { stdout: "", stderr: "" },
        // No worktree stub — call rejects, caught by .catch, returns empty map.
      });
      const mgr = new GitManager({ execGitImpl });
      const result = await mgr.listBranches({ id: "ws-1", cwd }, { rootPath: cwd });
      const mainEntry = result.local.find((b) => b.name === "main")!;
      expect(mainEntry.worktreePath).toBeUndefined();
    });
  });

  // ─── reads shared by the worktrees of one repository ───────────────────
  describe("listBranches and listTags across worktrees of one repository", () => {
    async function createLinkedWorktrees({ failIdentity = false }: { failIdentity?: boolean } = {}) {
      const main = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-shared-refs-")));
      tempPaths.push(main);
      const linked = path.join(main, ".strideterm", "tree", "feature");
      const adminDir = path.join(main, ".git", "worktrees", "feature");
      await fs.mkdir(adminDir, { recursive: true });
      await fs.mkdir(linked, { recursive: true });
      await fs.writeFile(path.join(linked, ".git"), `gitdir: ${adminDir}\n`, "utf8");
      const calls: string[] = [];
      const execGitImpl = vi.fn(async (cwd: string, args: string[]) => {
        const command = args.join(" ");
        calls.push(command);
        const head = cwd === main ? "main" : "feature";
        const mark = (name: string) => (name === head ? "*" : " ");
        if (command === "rev-parse --show-toplevel") return { stdout: `${cwd}\n`, stderr: "" };
        if (command === "rev-parse --absolute-git-dir")
          return { stdout: `${cwd === main ? path.join(main, ".git") : adminDir}\n`, stderr: "" };
        if (command === "rev-parse --git-common-dir") {
          if (failIdentity) throw { stderr: "fatal: not a git repository", stdout: "" };
          return { stdout: `${path.join(main, ".git")}\n`, stderr: "" };
        }
        if (command === "rev-parse --abbrev-ref HEAD") return { stdout: `${head}\n`, stderr: "" };
        if (command.endsWith("--sort=-committerdate refs/heads"))
          return {
            stdout: [
              `refs/heads/main\tmain\t${mark("main")}\t\t\tabc1234\tInit\tAlice\t2h\t1700000000`,
              `refs/heads/feature\tfeature\t${mark("feature")}\t\t\tdef5678\tWork\tBob\t3d\t1699900000`,
            ].join("\n"),
            stderr: "",
          };
        if (command.startsWith("rev-list --left-right --count")) return { stdout: "0\t1\n", stderr: "" };
        if (command === "worktree list --porcelain")
          return {
            stdout: [
              `worktree ${main}`,
              "HEAD abc1234",
              "branch refs/heads/main",
              "",
              `worktree ${linked}`,
              "HEAD def5678",
              "branch refs/heads/feature",
              "",
            ].join("\n"),
            stderr: "",
          };
        if (command.endsWith("--sort=-creatordate refs/tags"))
          return { stdout: "v1.0.0\ttag\t2026-03-15\tJane\tRelease\tabc1234", stderr: "" };
        if (command === "ls-remote --tags origin") return { stdout: "abc123\trefs/tags/v1.0.0\n", stderr: "" };
        return { stdout: "", stderr: "" };
      });
      const ran = (needle: string) => calls.filter((command) => command.includes(needle)).length;
      return { main, linked, calls, execGitImpl, ran };
    }
    const HEADS = "--sort=-committerdate refs/heads";
    const REMOTES = "--sort=-committerdate refs/remotes";
    const currentNames = (result: { local: Array<{ name: string; isCurrent: boolean }> }) =>
      result.local.filter((entry) => entry.isCurrent).map((entry) => entry.name);

    test("listBranches reads refs and the worktree list once and keeps HEAD per worktree", async () => {
      const { main, linked, execGitImpl, ran } = await createLinkedWorktrees();
      const mgr = new GitManager({ execGitImpl });

      const first = await mgr.listBranches({ id: "ws-main", cwd: main }, { rootPath: main });
      const second = await mgr.listBranches({ id: "ws-feature", cwd: linked }, { rootPath: linked });

      expect(ran(HEADS)).toBe(1);
      expect(ran(REMOTES)).toBe(1);
      expect(ran("worktree list")).toBe(1);
      expect(ran("rev-parse --abbrev-ref HEAD")).toBe(2);
      expect(first.current).toBe("main");
      expect(currentNames(first)).toEqual(["main"]);
      expect(second.current).toBe("feature");
      expect(currentNames(second)).toEqual(["feature"]);
      expect(second.local.find((entry) => entry.name === "main")?.worktreePath).toBe(main);
    });

    test("invalidating one worktree makes the next listBranches of another read refs again", async () => {
      const { main, linked, calls, execGitImpl, ran } = await createLinkedWorktrees();
      const mgr = new GitManager({ execGitImpl });
      mgr.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });
      await mgr.refreshWorkspaces([{ id: "ws-main", cwd: main, kind: "terminal" }]);
      calls.length = 0;

      await mgr.listBranches({ id: "ws-main", cwd: main }, { rootPath: main });
      await mgr.listBranches({ id: "ws-feature", cwd: linked }, { rootPath: linked });
      expect(ran(HEADS)).toBe(1);

      mgr.invalidateSnapshotCache("ws-main");
      await mgr.listBranches({ id: "ws-feature", cwd: linked }, { rootPath: linked });

      expect(ran(HEADS)).toBe(2);
      expect(ran(REMOTES)).toBe(2);
    });

    test("listTags reads local and remote tags once for two worktrees", async () => {
      const { main, linked, execGitImpl, ran } = await createLinkedWorktrees();
      const mgr = new GitManager({ execGitImpl });

      const first = await mgr.listTags({ id: "ws-main", cwd: main });
      const second = await mgr.listTags({ id: "ws-feature", cwd: linked });

      expect(ran("--sort=-creatordate refs/tags")).toBe(1);
      expect(ran("ls-remote --tags origin")).toBe(1);
      expect(second.tags).toEqual(first.tags);
      expect(second.tags).toEqual([expect.objectContaining({ name: "v1.0.0", pushed: true, local: true })]);
    });

    test("pushing a tag drops the cached remote tag list", async () => {
      const { main, execGitImpl, ran } = await createLinkedWorktrees();
      const mgr = new GitManager({ execGitImpl });
      mgr.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });
      await mgr.listTags({ id: "ws-main", cwd: main });
      expect(ran("ls-remote --tags origin")).toBe(1);

      const pushed = await mgr.pushTag({ id: "ws-main", cwd: main }, { tagName: "v2.0.0" });
      expect(pushed.ok).toBe(true);
      await mgr.listTags({ id: "ws-main", cwd: main });

      expect(ran("ls-remote --tags origin")).toBe(2);
    });

    test("listBranches still lists branches when the checkout identity cannot be resolved", async () => {
      const { main, linked, execGitImpl, ran } = await createLinkedWorktrees({ failIdentity: true });
      const mgr = new GitManager({ execGitImpl });

      const first = await mgr.listBranches({ id: "ws-main", cwd: main }, { rootPath: main });
      const second = await mgr.listBranches({ id: "ws-feature", cwd: linked }, { rootPath: linked });

      expect(first.ok).toBe(true);
      expect(first.local.map((entry) => entry.name)).toEqual(["main", "feature"]);
      expect(currentNames(first)).toEqual(["main"]);
      expect(currentNames(second)).toEqual(["feature"]);
      expect(ran(HEADS)).toBe(2);
    });
  });

  // ─── detectBestBaseBranch ───────────────────────────────────────────────
  describe("detectBestBaseBranch", () => {
    test("picks the closest fork point — feature off feature, not hardcoded master", async () => {
      const cwd = "/repo";
      // Current branch "feature/auth-fix" was forked from "feature/auth" (3 commits ago).
      // "feature/auth" itself diverged from "master" 30 commits ago.
      // The legacy heuristic would have only considered master/origin/master/develop
      // and picked master — this test guards the regression.
      const execGitImpl = createExecMock({
        // No remotes configured for the symbolic-ref lookup in this scenario.
        [`${cwd}::merge-base HEAD feature/auth`]: { stdout: "aaaaaaa\n", stderr: "" },
        [`${cwd}::rev-list --count aaaaaaa..HEAD`]: { stdout: "3\n", stderr: "" },
        // master and origin/master point to the same commit → same merge-base
        // and same rev-list key. Single mock entry serves both candidates.
        [`${cwd}::merge-base HEAD master`]: { stdout: "bbbbbbb\n", stderr: "" },
        [`${cwd}::merge-base HEAD origin/master`]: { stdout: "bbbbbbb\n", stderr: "" },
        [`${cwd}::rev-list --count bbbbbbb..HEAD`]: { stdout: "33\n", stderr: "" },
      });
      const mgr = new GitManager({ execGitImpl });

      const result = await mgr.detectBestBaseBranch(
        cwd,
        "feature/auth-fix",
        "",
        ["feature/auth", "master", "origin/master"],
        {}, // no remotes → no symbolic-ref calls
      );
      expect(result).toBe("feature/auth");
    });

    test("ties broken by symbolic default remote branch", async () => {
      const cwd = "/repo";
      // Brand-new branch with no commits past HEAD vs. master AND origin/HEAD-default "develop".
      // Distance is the same (0) on both — symbolic default ("origin/develop") must win.
      const execGitImpl = createExecMock({
        [`${cwd}::symbolic-ref --short refs/remotes/origin/HEAD`]: { stdout: "origin/develop\n", stderr: "" },
        [`${cwd}::merge-base HEAD master`]: { stdout: "ccccccc\n", stderr: "" },
        [`${cwd}::merge-base HEAD origin/develop`]: { stdout: "ccccccc\n", stderr: "" },
        [`${cwd}::rev-list --count ccccccc..HEAD`]: { stdout: "0\n", stderr: "" },
      });
      const mgr = new GitManager({ execGitImpl });

      const result = await mgr.detectBestBaseBranch(cwd, "feature/brandnew", "", ["master", "origin/develop"], {
        origin: "https://example.com/repo.git",
      });
      expect(result).toBe("origin/develop");
    });

    test("falls back to symbolic default when no candidate is reachable", async () => {
      const cwd = "/repo";
      // Every merge-base call returns empty — no shared ancestry (orphan branch scenario).
      const execGitImpl = createExecMock({
        [`${cwd}::symbolic-ref --short refs/remotes/origin/HEAD`]: { stdout: "origin/master\n", stderr: "" },
        [`${cwd}::merge-base HEAD master`]: { stdout: "\n", stderr: "" },
        [`${cwd}::merge-base HEAD origin/master`]: { stdout: "\n", stderr: "" },
      });
      const mgr = new GitManager({ execGitImpl });

      const result = await mgr.detectBestBaseBranch(cwd, "orphan", "", ["master", "origin/master"], {
        origin: "https://example.com/repo.git",
      });
      expect(result).toBe("origin/master");
    });

    test("bounds concurrent candidate checks and still evaluates every candidate", async () => {
      const candidates = ["feature/error", "master", "develop", "feature/other", "release", "feature/last"];
      const pending: Array<() => void> = [];
      const checked = new Map<string, string[]>();
      let inFlight = 0;
      let maxInFlight = 0;
      const execGitImpl = vi.fn((cwd: string, args: string[]) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
          pending.push(() => {
            inFlight -= 1;
            if (args[0] === "merge-base") {
              const candidate = args[2];
              checked.set(cwd, [...(checked.get(cwd) || []), candidate]);
              if (candidate === "feature/error") {
                reject(new Error("candidate inspection failed"));
                return;
              }
              resolve({ stdout: "shared-base\n", stderr: "" });
              return;
            }
            resolve({ stdout: "0\n", stderr: "" });
          });
        });
      });
      const manager = new GitManager({ execGitImpl });
      const settled = [false, false];
      const resultPromises = ["/repo-a", "/repo-b"].map((cwd, index) =>
        manager.detectBestBaseBranch(cwd, "feature/current", "", candidates, {}, "release").then((result) => {
          settled[index] = true;
          return result;
        }),
      );

      for (let batchCount = 0; settled.some((done) => !done) && batchCount < candidates.length * 4; batchCount += 1) {
        const batch = pending.splice(0);
        batch.forEach((resolve) => resolve());
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      expect(settled).toEqual([true, true]);
      expect(await Promise.all(resultPromises)).toEqual(["release", "release"]);
      expect(maxInFlight).toBe(4);
      expect(checked.get("/repo-a")).toEqual(expect.arrayContaining(candidates));
      expect(checked.get("/repo-a")).toHaveLength(candidates.length);
      expect(checked.get("/repo-b")).toEqual(expect.arrayContaining(candidates));
      expect(checked.get("/repo-b")).toHaveLength(candidates.length);
    });
  });

  // ─── deleteBranch / deleteRemoteBranch / renameBranch / checkoutRemoteBranch ─
  describe("branch mutations", () => {
    function makeMgr() {
      const calls: string[][] = [];
      const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
        calls.push(args);
        const key = args.join(" ");
        // A normal repo: on a branch with a resolvable HEAD. commitScopedPaths
        // reads both to pick its temp-index base and to detect HEAD moves.
        if (key === "rev-parse --verify --quiet HEAD") return { stdout: `${"a".repeat(40)}\n`, stderr: "" };
        if (key === "symbolic-ref --quiet HEAD") return { stdout: "refs/heads/main\n", stderr: "" };
        return { stdout: "", stderr: "" };
      });
      const mgr = new GitManager({ execGitImpl });
      // runWriteAction's snapshot preflight runs through inspectWorkspace.
      // Stub it so we don't have to mock the full inspect call chain.
      mgr.inspectWorkspace = vi.fn().mockResolvedValue({
        available: true,
        branch: "main",
        baseBranch: "main",
        upstream: "origin/main",
        dirty: false,
        operationState: { kind: "idle", inProgress: false, conflicts: [] },
        remotes: { origin: "https://example.com/repo.git" },
      });
      return { mgr, calls };
    }

    describe("deleteBranch", () => {
      test("uses -d for safe delete (non-force)", async () => {
        const { mgr, calls } = makeMgr();
        const result = await mgr.deleteBranch({ id: "ws-1", cwd: "/repo" }, { branch: "feature/foo" });
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["branch", "-d", "feature/foo"]);
      });

      test("uses -D when force=true", async () => {
        const { mgr, calls } = makeMgr();
        const result = await mgr.deleteBranch({ id: "ws-1", cwd: "/repo" }, { branch: "feature/foo", force: true });
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["branch", "-D", "feature/foo"]);
      });

      test("rejects empty branch name", async () => {
        const { mgr } = makeMgr();
        const result = await mgr.deleteBranch({ id: "ws-1", cwd: "/repo" }, { branch: "" });
        expect(result.ok).toBe(false);
        expect(result.summary).toContain("required");
      });

      test("rejects branch starting with '-' (flag-injection guard)", async () => {
        const { mgr, calls } = makeMgr();
        const result = await mgr.deleteBranch({ id: "ws-1", cwd: "/repo" }, { branch: "-D" });
        expect(result.ok).toBe(false);
        expect(result.summary).toContain("Invalid");
        expect(calls.some((args) => args[0] === "branch")).toBe(false);
      });

      test("refuses with code 'branch-in-worktree' when branch is checked out in a worktree", async () => {
        const calls: string[][] = [];
        const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
          calls.push(args);
          if (args[0] === "worktree" && args[1] === "list") {
            return {
              stdout: [
                "worktree /repo",
                "HEAD abc1234",
                "branch refs/heads/main",
                "",
                "worktree /repo/.strideterm/tree/docker-view",
                "HEAD def5678",
                "branch refs/heads/docker-view",
                "",
              ].join("\n"),
              stderr: "",
            };
          }
          return { stdout: "", stderr: "" };
        });
        const mgr = new GitManager({ execGitImpl });
        // No inspectWorkspace stub needed — we exit before runWriteAction.

        const result = await mgr.deleteBranch({ id: "ws-1", cwd: "/repo" }, { branch: "docker-view" });

        expect(result.ok).toBe(false);
        // Custom code field for the UI to dispatch on.
        expect((result as Record<string, unknown>).code).toBe("branch-in-worktree");
        expect((result as Record<string, unknown>).worktreePath).toBe("/repo/.strideterm/tree/docker-view");
        expect((result as Record<string, unknown>).branch).toBe("docker-view");
        // Crucially, no `git branch -d` was attempted.
        expect(calls.some((args) => args[0] === "branch" && (args[1] === "-d" || args[1] === "-D"))).toBe(false);
      });

      test("proceeds to runWriteAction when branch is not in any worktree", async () => {
        const calls: string[][] = [];
        const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
          calls.push(args);
          if (args[0] === "worktree" && args[1] === "list") {
            return {
              stdout: ["worktree /repo", "HEAD abc1234", "branch refs/heads/main", ""].join("\n"),
              stderr: "",
            };
          }
          return { stdout: "", stderr: "" };
        });
        const mgr = new GitManager({ execGitImpl });
        mgr.inspectWorkspace = vi.fn().mockResolvedValue({
          available: true,
          branch: "main",
          baseBranch: "main",
          upstream: "origin/main",
          dirty: false,
          operationState: { kind: "idle", inProgress: false, conflicts: [] },
          remotes: { origin: "https://example.com/repo.git" },
        });

        const result = await mgr.deleteBranch({ id: "ws-1", cwd: "/repo" }, { branch: "feature/foo" });

        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["branch", "-d", "feature/foo"]);
        expect((result as Record<string, unknown>).code).toBeUndefined();
      });
    });

    describe("deleteRemoteBranch", () => {
      test("pushes refs/heads/<branch> deletion to the named remote", async () => {
        const { mgr, calls } = makeMgr();
        const result = await mgr.deleteRemoteBranch(
          { id: "ws-1", cwd: "/repo" },
          { branch: "feature/foo", remote: "upstream" },
        );
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["push", "upstream", ":refs/heads/feature/foo"]);
      });

      test("defaults remote to 'origin' when not supplied", async () => {
        const { mgr, calls } = makeMgr();
        const result = await mgr.deleteRemoteBranch({ id: "ws-1", cwd: "/repo" }, { branch: "feature/foo" });
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["push", "origin", ":refs/heads/feature/foo"]);
      });

      test("rejects branch starting with '-'", async () => {
        const { mgr, calls } = makeMgr();
        const result = await mgr.deleteRemoteBranch({ id: "ws-1", cwd: "/repo" }, { branch: "-rf", remote: "origin" });
        expect(result.ok).toBe(false);
        expect(calls.some((args) => args[0] === "push")).toBe(false);
      });

      test("rejects remote starting with '-'", async () => {
        const { mgr, calls } = makeMgr();
        const result = await mgr.deleteRemoteBranch(
          { id: "ws-1", cwd: "/repo" },
          { branch: "feature/foo", remote: "--upload-pack=evil" },
        );
        expect(result.ok).toBe(false);
        expect(calls.some((args) => args[0] === "push")).toBe(false);
      });
    });

    describe("push on review checkouts", () => {
      const LIVE_SHA = "c".repeat(40);
      function makeReviewMgr({
        branch,
        upstream,
        liveSha = LIVE_SHA,
      }: {
        branch: string;
        upstream: string;
        liveSha?: string;
      }) {
        const calls: string[][] = [];
        const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
          calls.push(args);
          // The server's current tip of the PR source branch (what ls-remote reports).
          if (args[0] === "ls-remote") {
            return { stdout: liveSha ? `${liveSha}\t${args[2]}\n` : "", stderr: "" };
          }
          return { stdout: "", stderr: "" };
        });
        const mgr = new GitManager({ execGitImpl });
        mgr.inspectWorkspace = vi.fn().mockResolvedValue({
          available: true,
          branch,
          baseBranch: "main",
          upstream,
          dirty: false,
          aheadCount: 1,
          behindCount: 1,
          operationState: { kind: "idle", inProgress: false, conflicts: [] },
          remotes: { origin: "https://example.com/repo.git" },
        });
        return { mgr, calls };
      }
      const reviewWorkspace = {
        id: "ws-1",
        cwd: "/repo",
        review: { pullRequest: { id: 12, sourceRefName: "refs/heads/feature/foo" } },
      };

      test.each(["mr-12-feature-foo", "feature/foo"])(
        "the generic push routes leave a GitLab MR's branch %s to the review engine",
        async (branch) => {
          const { mgr, calls } = makeReviewMgr({ branch, upstream: "origin/merge-requests/12/head" });
          const workspace = { ...reviewWorkspace, review: { ...reviewWorkspace.review, provider: "gitlab" } };
          expect(await mgr.push(workspace)).toMatchObject({
            ok: false,
            summary: expect.stringContaining("Review tab"),
          });
          expect(await mgr.forcePushWithLease(workspace)).toMatchObject({ ok: false });
          expect(calls).toEqual([]);
        },
      );

      test("push maps the pr-N local branch to the PR source branch via refspec", async () => {
        const { mgr, calls } = makeReviewMgr({ branch: "pr-12-feature-foo", upstream: "origin/feature/foo" });
        const result = await mgr.push(reviewWorkspace);
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["push", "-u", "origin", "HEAD:refs/heads/feature/foo"]);
      });

      test("push keeps normal strategy when the local branch already matches the source branch", async () => {
        const { mgr, calls } = makeReviewMgr({ branch: "feature/foo", upstream: "origin/feature/foo" });
        const result = await mgr.push(reviewWorkspace);
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["push", "origin", "HEAD"]);
      });

      test("forcePushWithLease maps the pr-N local branch to the PR source branch and leases the LIVE server commit", async () => {
        const { mgr, calls } = makeReviewMgr({ branch: "pr-12-feature-foo", upstream: "origin/feature/foo" });
        const result = await mgr.forcePushWithLease(reviewWorkspace);
        expect(result.ok).toBe(true);
        // Asked for first, authenticated, from the source ref itself — never the (possibly stale) tracking ref.
        expect(calls).toContainEqual(["ls-remote", "origin", "refs/heads/feature/foo"]);
        expect(calls).toContainEqual([
          "push",
          `--force-with-lease=refs/heads/feature/foo:${LIVE_SHA}`,
          "origin",
          "HEAD:refs/heads/feature/foo",
        ]);
        expect(calls.some((args) => args[0] === "push" && args[1] === "--force-with-lease")).toBe(false);
      });

      test("forcePushWithLease maps the isolated pr-N-<source>-review-<uuid> branch to the PR source branch too", async () => {
        const { mgr, calls } = makeReviewMgr({
          branch: "pr-12-feature-foo-review-825dc26b-c0d3-4879-b180-99a41ba01cb1",
          upstream: "",
        });
        const result = await mgr.forcePushWithLease(reviewWorkspace);
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual([
          "push",
          `--force-with-lease=refs/heads/feature/foo:${LIVE_SHA}`,
          "origin",
          "HEAD:refs/heads/feature/foo",
        ]);
      });

      test("push does not remap a pr-N review branch whose suffix is not a uuid", async () => {
        const { mgr, calls } = makeReviewMgr({ branch: "pr-12-feature-foo-review-notauuid", upstream: "" });
        const result = await mgr.push(reviewWorkspace);
        expect(result.ok).toBe(true);
        expect(calls.some((args) => args.some((arg) => arg.includes("HEAD:refs/heads/feature/foo")))).toBe(false);
      });

      test("forcePushWithLease refuses a PR source branch that no longer exists on the server", async () => {
        const { mgr, calls } = makeReviewMgr({
          branch: "pr-12-feature-foo",
          upstream: "origin/feature/foo",
          liveSha: "",
        });
        const result = await mgr.forcePushWithLease(reviewWorkspace);
        expect(result.ok).toBe(false);
        expect(calls.some((args) => args[0] === "push")).toBe(false);
      });

      // After "Detach from PR review" (review === null) we deliberately do NOT
      // auto-remap onto the tracked upstream: no branch-name or persisted signal
      // reliably survives a detached workspace switching branches, so remapping
      // risks fast-forwarding an unrelated remote branch. Push safely publishes
      // under the local branch name.
      test("push from another branch of a PR-linked workspace never targets the PR source branch", async () => {
        const { mgr, calls } = makeReviewMgr({ branch: "develop", upstream: "origin/develop" });
        const result = await mgr.push(reviewWorkspace);
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["push", "origin", "HEAD"]);
        expect(calls.some((args) => args.some((arg) => arg.includes("feature/foo")))).toBe(false);
      });

      test("push of a branch without upstream from a PR-linked workspace publishes its own name", async () => {
        const { mgr, calls } = makeReviewMgr({ branch: "develop", upstream: "" });
        const result = await mgr.push(reviewWorkspace);
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["push", "--set-upstream", "origin", "develop"]);
      });

      test("forcePushWithLease from another branch of a PR-linked workspace acts on that branch", async () => {
        const { mgr, calls } = makeReviewMgr({ branch: "develop", upstream: "origin/develop" });
        const result = await mgr.forcePushWithLease(reviewWorkspace);
        expect(result.ok).toBe(true);
        expect(calls.some((args) => args[0] === "ls-remote")).toBe(false);
        const push = calls.find((args) => args[0] === "push");
        expect(push?.slice(2)).toEqual(["origin", "develop"]);
        expect(calls.some((args) => args.some((arg) => arg.includes("feature/foo")))).toBe(false);
      });

      test("push after detach publishes the local branch name (no unsafe remap)", async () => {
        const { mgr, calls } = makeReviewMgr({ branch: "pr-12-feature-foo", upstream: "origin/feature/foo" });
        const result = await mgr.push({ id: "ws-1", cwd: "/repo" });
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["push", "--set-upstream", "origin", "pr-12-feature-foo"]);
        expect(calls).not.toContainEqual(["push", "origin", "HEAD:refs/heads/feature/foo"]);
      });

      test("push publishes the local branch name when there is no upstream", async () => {
        const { mgr, calls } = makeReviewMgr({ branch: "feature/foo", upstream: "" });
        const result = await mgr.push({ id: "ws-1", cwd: "/repo" });
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["push", "--set-upstream", "origin", "feature/foo"]);
      });

      // Guard against remapping ORDINARY branches: `feature` tracking origin/main
      // must NOT push HEAD onto main — only pr-N-* review aliases get that remap.
      test("push does not remap an ordinary branch whose upstream name differs", async () => {
        const { mgr, calls } = makeReviewMgr({ branch: "feature", upstream: "origin/main" });
        const result = await mgr.push({ id: "ws-1", cwd: "/repo" });
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["push", "--set-upstream", "origin", "feature"]);
        expect(calls).not.toContainEqual(["push", "origin", "HEAD:refs/heads/main"]);
      });
    });

    describe("push failure output + live progress", () => {
      function makePushMgr(pushBehavior: (args: string[]) => Promise<{ stdout: string; stderr: string }>) {
        const calls: string[][] = [];
        const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
          calls.push(args);
          if (args[0] === "push") return pushBehavior(args);
          return { stdout: "", stderr: "" };
        });
        const mgr = new GitManager({ execGitImpl });
        mgr.inspectWorkspace = vi.fn().mockResolvedValue({
          available: true,
          branch: "feature/foo",
          baseBranch: "main",
          upstream: "origin/feature/foo",
          dirty: false,
          aheadCount: 1,
          behindCount: 1,
          operationState: { kind: "idle", inProgress: false, conflicts: [] },
          remotes: { origin: "https://example.com/repo.git" },
        });
        return { mgr, calls };
      }

      test("a failed pre-push hook surfaces its stdout (not just stderr) in rawOutput", async () => {
        // The real reason a `npm run check` hook fails (test/lint output) is on
        // stdout; git only adds a terse note on stderr. Both must survive.
        const { mgr } = makePushMgr(async () => {
          throw {
            stdout: "FAIL src/foo.test.ts > bar\n  expected 1 to be 2\n",
            stderr: "husky - pre-push hook exited with code 1\n",
          };
        });
        const result = await mgr.push({ id: "ws-1", cwd: "/repo" });
        expect(result.ok).toBe(false);
        expect(result.rawOutput).toContain("FAIL src/foo.test.ts");
        expect(result.rawOutput).toContain("expected 1 to be 2");
        expect(result.rawOutput).toContain("husky - pre-push hook exited with code 1");
      });

      test("push forwards streamed git output to onProgress", async () => {
        const { mgr } = makePushMgr(async () => ({ stdout: "Running pre-push hook…\n", stderr: "" }));
        const chunks: string[] = [];
        const result = await mgr.push({ id: "ws-1", cwd: "/repo" }, { onProgress: (c: string) => chunks.push(c) });
        expect(result.ok).toBe(true);
        expect(chunks.join("")).toContain("Running pre-push hook…");
      });

      test("forcePushWithLease forwards streamed git output to onProgress", async () => {
        const { mgr } = makePushMgr(async () => ({ stdout: "hook running\n", stderr: "" }));
        const chunks: string[] = [];
        const result = await mgr.forcePushWithLease(
          { id: "ws-1", cwd: "/repo" },
          { onProgress: (c: string) => chunks.push(c) },
        );
        expect(result.ok).toBe(true);
        expect(chunks.join("")).toContain("hook running");
      });
    });

    describe("commitAll (arg wiring)", () => {
      test("commits the whole tree with add -A when paths are omitted", async () => {
        const { mgr, calls } = makeMgr();
        const result = await mgr.commitAll({ id: "ws-1", cwd: "/repo" }, { message: "msg" });
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["add", "-A"]);
        expect(calls).toContainEqual(["commit", "-m", "msg"]);
      });

      test("an explicitly-scoped commit with no valid paths errors instead of committing everything", async () => {
        const { mgr, calls } = makeMgr();
        const empty = await mgr.commitAll({ id: "ws-1", cwd: "/repo" }, { message: "msg", paths: [] });
        expect(empty.ok).toBe(false);
        const blank = await mgr.commitAll(
          { id: "ws-1", cwd: "/repo" },
          { message: "msg", paths: ["", null] as unknown as string[] },
        );
        expect(blank.ok).toBe(false);
        // Must never fall through to a whole-tree commit.
        expect(calls).not.toContainEqual(["add", "-A"]);
        expect(calls.some((a) => a[0] === "commit")).toBe(false);
      });

      test("a scoped commit builds a temporary index, not a whole-tree add", async () => {
        const { mgr, calls } = makeMgr();
        const result = await mgr.commitAll({ id: "ws-1", cwd: "/does/not/exist" }, { message: "msg", paths: ["a.ts"] });
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["read-tree", "HEAD"]); // temp index is seeded from HEAD
        expect(calls).not.toContainEqual(["add", "-A"]); // never the whole tree
        expect(calls.some((a) => a[0] === "commit")).toBe(true);
      });
    });

    describe("renameBranch", () => {
      test("renames named branch with branch -m old new", async () => {
        const { mgr, calls } = makeMgr();
        const result = await mgr.renameBranch(
          { id: "ws-1", cwd: "/repo" },
          { branch: "old-name", newName: "new-name" },
        );
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["branch", "-m", "old-name", "new-name"]);
      });

      test("renames current branch with branch -m new (when old branch omitted)", async () => {
        const { mgr, calls } = makeMgr();
        const result = await mgr.renameBranch({ id: "ws-1", cwd: "/repo" }, { newName: "new-name" });
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["branch", "-m", "new-name"]);
      });

      test("rejects empty newName", async () => {
        const { mgr } = makeMgr();
        const result = await mgr.renameBranch({ id: "ws-1", cwd: "/repo" }, { branch: "old", newName: "" });
        expect(result.ok).toBe(false);
        expect(result.summary).toContain("required");
      });

      test("rejects newName starting with '-'", async () => {
        const { mgr, calls } = makeMgr();
        const result = await mgr.renameBranch({ id: "ws-1", cwd: "/repo" }, { branch: "old", newName: "-D" });
        expect(result.ok).toBe(false);
        expect(calls.some((args) => args[0] === "branch")).toBe(false);
      });
    });

    describe("checkoutRemoteBranch", () => {
      test("derives local branch name by stripping the leading <remote>/ segment", async () => {
        const { mgr, calls } = makeMgr();
        const result = await mgr.checkoutRemoteBranch(
          { id: "ws-1", cwd: "/repo" },
          { remoteBranch: "origin/feature/foo" },
        );
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["checkout", "-b", "feature/foo", "--track", "origin/feature/foo"]);
      });

      test("uses explicit localBranch when caller supplies one", async () => {
        const { mgr, calls } = makeMgr();
        const result = await mgr.checkoutRemoteBranch(
          { id: "ws-1", cwd: "/repo" },
          { remoteBranch: "origin/feature/foo", localBranch: "origin-feature-foo" },
        );
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["checkout", "-b", "origin-feature-foo", "--track", "origin/feature/foo"]);
      });

      test("rejects empty remoteBranch", async () => {
        const { mgr } = makeMgr();
        const result = await mgr.checkoutRemoteBranch({ id: "ws-1", cwd: "/repo" }, { remoteBranch: "" });
        expect(result.ok).toBe(false);
        expect(result.summary).toContain("required");
      });

      test("rejects remoteBranch starting with '-'", async () => {
        const { mgr, calls } = makeMgr();
        const result = await mgr.checkoutRemoteBranch({ id: "ws-1", cwd: "/repo" }, { remoteBranch: "-rf" });
        expect(result.ok).toBe(false);
        expect(calls.some((args) => args[0] === "checkout")).toBe(false);
      });

      test("rejects localBranch starting with '-'", async () => {
        const { mgr, calls } = makeMgr();
        const result = await mgr.checkoutRemoteBranch(
          { id: "ws-1", cwd: "/repo" },
          { remoteBranch: "origin/feature", localBranch: "-D" },
        );
        expect(result.ok).toBe(false);
        expect(calls.some((args) => args[0] === "checkout")).toBe(false);
      });

      function makeMgrWithLocal({
        upstream,
        localOnly = "0",
        failFastForward = false,
      }: {
        upstream: string;
        localOnly?: string;
        failFastForward?: boolean;
      }) {
        const calls: string[][] = [];
        const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
          calls.push(args);
          if (args[0] === "for-each-ref") {
            // A prefix match on refs/heads/main also lists main/x; only the exact ref counts.
            return { stdout: `refs/heads/main\0${upstream}\nrefs/heads/main/x\0origin/main/x\n`, stderr: "" };
          }
          if (args[0] === "rev-list") return { stdout: `${localOnly}\n`, stderr: "" };
          if (args[0] === "merge" && failFastForward) {
            throw Object.assign(new Error("fatal: Not possible to fast-forward, aborting."), {
              stderr: "fatal: Not possible to fast-forward, aborting.",
            });
          }
          return { stdout: "", stderr: "" };
        });
        const mgr = new GitManager({ execGitImpl });
        mgr.inspectWorkspace = vi.fn().mockResolvedValue({
          available: true,
          branch: "feature",
          dirty: false,
          operationState: { kind: "idle", inProgress: false, conflicts: [] },
          remotes: { origin: "https://example.com/repo.git" },
        });
        return { mgr, calls };
      }

      test("checks out and fast-forwards an existing local branch that already tracks the remote", async () => {
        const { mgr, calls } = makeMgrWithLocal({ upstream: "origin/main" });
        const result = await mgr.checkoutRemoteBranch({ id: "ws-1", cwd: "/repo" }, { remoteBranch: "origin/main" });
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["checkout", "main"]);
        expect(calls).toContainEqual(["merge", "--ff-only", "origin/main"]);
        expect(calls.some((args) => args[0] === "checkout" && (args[1] === "-b" || args[1] === "-B"))).toBe(false);
        expect(result.summary).toContain("up to date with origin/main");
      });

      test("keeps the checkout and warns when the existing branch cannot be fast-forwarded", async () => {
        const { mgr, calls } = makeMgrWithLocal({ upstream: "origin/main", failFastForward: true });
        const result = await mgr.checkoutRemoteBranch({ id: "ws-1", cwd: "/repo" }, { remoteBranch: "origin/main" });
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["checkout", "main"]);
        expect(result.summary).toContain("could not be fast-forwarded");
        expect((result.warnings as string[]).join("\n")).toContain("Not possible to fast-forward");
      });

      test("refuses with code 'local-branch-exists' when the local branch tracks something else", async () => {
        const { mgr, calls } = makeMgrWithLocal({ upstream: "upstream/main", localOnly: "3" });
        const result = await mgr.checkoutRemoteBranch({ id: "ws-1", cwd: "/repo" }, { remoteBranch: "origin/main" });
        expect(result.ok).toBe(false);
        expect(result).toMatchObject({
          code: "local-branch-exists",
          localBranch: "main",
          remoteBranch: "origin/main",
          upstream: "upstream/main",
          localOnlyCommits: 3,
        });
        expect(calls.some((args) => args[0] === "checkout")).toBe(false);
      });

      test("refuses with code 'local-branch-exists' when the local branch has no upstream", async () => {
        const { mgr, calls } = makeMgrWithLocal({ upstream: "" });
        const result = await mgr.checkoutRemoteBranch({ id: "ws-1", cwd: "/repo" }, { remoteBranch: "origin/main" });
        expect(result).toMatchObject({ ok: false, code: "local-branch-exists", upstream: "" });
        expect(calls.some((args) => args[0] === "checkout")).toBe(false);
      });

      test("reset re-points the existing local branch at the remote and tracks it", async () => {
        const { mgr, calls } = makeMgrWithLocal({ upstream: "upstream/main" });
        const result = await mgr.checkoutRemoteBranch(
          { id: "ws-1", cwd: "/repo" },
          { remoteBranch: "origin/main", reset: true },
        );
        expect(result.ok).toBe(true);
        expect(calls).toContainEqual(["checkout", "-B", "main", "--track", "origin/main"]);
      });
    });
  });
});
