/// <reference types="node" />
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { describe, expect, test, vi } from "vitest";
import { GitManager } from "./git-manager.js";
import {
  registerGitManagerCleanup,
  createGitFixture,
  GIT_AVAILABLE,
  tempPaths,
  createExecMock,
} from "../../test/helpers/git-manager-harness.js";

registerGitManagerCleanup();

describe("GitManager", () => {
  // --- Conflict resolution operations ---

  describe("skipCommit", () => {
    test("skips when rebase in progress", async () => {
      const calls: string[][] = [];
      const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
        calls.push(args);
        return { stdout: "Successfully skipped\n", stderr: "" };
      });
      const mgr = new GitManager({ execGitImpl });
      // mockResolvedValue (not Once): skipCommit's own pre-check inspects once,
      // hands that snapshot to runWriteAction (which no longer re-inspects),
      // and the post-success restoreParkedStashIfFinished check inspects once
      // more — so inspectWorkspace is called twice total, not three times.
      mgr.inspectWorkspace = vi.fn().mockResolvedValue({
        available: true,
        dirty: false,
        branch: "feature-x",
        baseBranch: "main",
        operationState: { kind: "rebase", inProgress: true, conflicts: ["a.py"], label: "Rebase in progress" },
      });
      const result = await mgr.skipCommit({ id: "ws", cwd: "/repo", kind: "terminal" });
      expect(result.ok).toBe(true);
      expect(calls).toContainEqual(["rebase", "--skip"]);
      expect(mgr.inspectWorkspace).toHaveBeenCalledTimes(2);
    });

    test("fails when no operation in progress", async () => {
      const mgr = new GitManager({ execGitImpl: vi.fn() });
      mgr.inspectWorkspace = vi.fn().mockResolvedValue({
        available: true,
        dirty: false,
        branch: "main",
        operationState: { kind: "idle", inProgress: false, conflicts: [] },
      });
      const result = await mgr.skipCommit({ id: "ws", cwd: "/repo", kind: "terminal" });
      expect(result.ok).toBe(false);
    });
  });

  // ─── runWriteAction snapshot passthrough ──────────────────────────
  // push/forcePushWithLease/continueOperation/abortOperation/skipCommit each
  // inspect the workspace themselves before deciding what to run, then used
  // to hand off to runWriteAction, which inspected *again* from scratch.
  // runWriteAction now accepts that already-computed snapshot instead of
  // redoing the same dozen-plus-subprocess inspect a moment later.
  describe("runWriteAction snapshot passthrough (no redundant re-inspect)", () => {
    function makeSnapshotSpyMgr(operationState = { kind: "idle", inProgress: false, conflicts: [] as string[] }) {
      const execGitImpl = vi.fn(async () => ({ stdout: "", stderr: "" }));
      const mgr = new GitManager({ execGitImpl });
      mgr.inspectWorkspace = vi.fn().mockResolvedValue({
        available: true,
        branch: "feature-x",
        baseBranch: "main",
        upstream: "origin/feature-x",
        dirty: false,
        aheadCount: 2,
        behindCount: 2,
        operationState,
        remotes: { origin: "https://example.com/repo.git" },
      });
      return { mgr, execGitImpl };
    }

    test("push inspects the workspace once instead of twice", async () => {
      const { mgr } = makeSnapshotSpyMgr();
      const result = await mgr.push({ id: "ws-1", cwd: "/repo" });
      expect(result.ok).toBe(true);
      expect(mgr.inspectWorkspace).toHaveBeenCalledTimes(1);
    });

    test("forcePushWithLease inspects the workspace once instead of twice", async () => {
      const { mgr } = makeSnapshotSpyMgr();
      const result = await mgr.forcePushWithLease({ id: "ws-1", cwd: "/repo" });
      expect(result.ok).toBe(true);
      expect(mgr.inspectWorkspace).toHaveBeenCalledTimes(1);
    });

    test("abortOperation inspects the workspace once instead of twice", async () => {
      const { mgr } = makeSnapshotSpyMgr({ kind: "rebase", inProgress: true, conflicts: [] });
      const result = await mgr.abortOperation({ id: "ws-1", cwd: "/repo" });
      expect(result.ok).toBe(true);
      expect(mgr.inspectWorkspace).toHaveBeenCalledTimes(1);
    });

    // continueOperation additionally re-inspects once more after a successful
    // run (restoreParkedStashIfFinished — an unrelated post-action check), so
    // its count drops from 3 to 2, not 2 to 1.
    test("continueOperation drops from 3 inspects to 2", async () => {
      const { mgr } = makeSnapshotSpyMgr({ kind: "rebase", inProgress: true, conflicts: [] });
      const result = await mgr.continueOperation({ id: "ws-1", cwd: "/repo" });
      expect(result.ok).toBe(true);
      expect(mgr.inspectWorkspace).toHaveBeenCalledTimes(2);
    });
  });

  describe("resolveConflict", () => {
    test("mode=ours runs checkout --ours then git add", async () => {
      const calls: string[][] = [];
      const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
        calls.push(args);
        return { stdout: "", stderr: "" };
      });
      const mgr = new GitManager({ execGitImpl });
      const result = await mgr.resolveConflict(
        { id: "ws", cwd: "/repo", kind: "terminal" },
        { filePath: "src/app.py", mode: "ours" },
      );
      expect(result.ok).toBe(true);
      expect(calls).toContainEqual(["checkout", "--ours", "--", "src/app.py"]);
      expect(calls).toContainEqual(["add", "--", "src/app.py"]);
    });

    test("mode=theirs runs checkout --theirs then git add", async () => {
      const calls: string[][] = [];
      const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
        calls.push(args);
        return { stdout: "", stderr: "" };
      });
      const mgr = new GitManager({ execGitImpl });
      const result = await mgr.resolveConflict(
        { id: "ws", cwd: "/repo", kind: "terminal" },
        { filePath: "src/app.py", mode: "theirs" },
      );
      expect(result.ok).toBe(true);
      expect(calls).toContainEqual(["checkout", "--theirs", "--", "src/app.py"]);
      expect(calls).toContainEqual(["add", "--", "src/app.py"]);
    });

    test("mode=delete runs git rm", async () => {
      const calls: string[][] = [];
      const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
        calls.push(args);
        return { stdout: "", stderr: "" };
      });
      const mgr = new GitManager({ execGitImpl });
      const result = await mgr.resolveConflict(
        { id: "ws", cwd: "/repo", kind: "terminal" },
        { filePath: "src/app.py", mode: "delete" },
      );
      expect(result.ok).toBe(true);
      expect(calls).toContainEqual(["rm", "-f", "--", "src/app.py"]);
    });

    test("mode=manual requires content", async () => {
      const mgr = new GitManager({ execGitImpl: vi.fn() });
      const result = await mgr.resolveConflict(
        { id: "ws", cwd: "/repo", kind: "terminal" },
        { filePath: "src/app.py", mode: "manual" },
      );
      expect(result.ok).toBe(false);
      expect(result.summary).toContain("Content is required");
    });

    test("rejects empty filePath", async () => {
      const mgr = new GitManager({ execGitImpl: vi.fn() });
      const result = await mgr.resolveConflict(
        { id: "ws", cwd: "/repo", kind: "terminal" },
        { filePath: "", mode: "ours" },
      );
      expect(result.ok).toBe(false);
    });
  });

  describe("unresolveConflict", () => {
    test("runs git checkout -m", async () => {
      const calls: string[][] = [];
      const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
        calls.push(args);
        return { stdout: "", stderr: "" };
      });
      const mgr = new GitManager({ execGitImpl });
      const result = await mgr.unresolveConflict(
        { id: "ws", cwd: "/repo", kind: "terminal" },
        { filePath: "src/app.py" },
      );
      expect(result.ok).toBe(true);
      expect(calls).toContainEqual(["checkout", "-m", "--", "src/app.py"]);
    });
  });

  describe("inspectOperationState with metadata", () => {
    test("detects rebase operation", async () => {
      const { root } = await createGitFixture();
      const rebaseMergeDir = path.join(root, ".git", "rebase-merge");
      await fs.mkdir(rebaseMergeDir, { recursive: true });
      await fs.writeFile(path.join(rebaseMergeDir, "msgnum"), "2\n");
      await fs.writeFile(path.join(rebaseMergeDir, "end"), "5\n");
      await fs.writeFile(path.join(rebaseMergeDir, "stopped-sha"), "abc1234567890\n");
      await fs.writeFile(path.join(rebaseMergeDir, "message"), "feat: add feature\n");
      await fs.writeFile(path.join(rebaseMergeDir, "head-name"), "refs/heads/main\n");
      await fs.writeFile(path.join(rebaseMergeDir, "onto_name"), "feature/x\n");

      const execGitImpl = vi.fn(async () => ({ stdout: "", stderr: "" }));
      const mgr = new GitManager({ execGitImpl });
      const state = await mgr.inspectOperationState(root, {
        gitDir: path.join(root, ".git"),
        gitCommonDir: path.join(root, ".git"),
      });

      expect(state.kind).toBe("rebase");
      expect(state.inProgress).toBe(true);
      expect(state.progress).toEqual({ current: 2, total: 5 });
      expect(state.currentCommit?.sha).toBe("abc1234");
      expect(state.currentCommit?.subject).toBe("feat: add feature");
      expect(state.sides?.ours).toBe("main");
      expect(state.sides?.theirs).toBe("feature/x");
    });
  });

  // Phase 1 §5 — integration round-trip against a REAL git repo: create a
  // conflict, resolve via each mode, and assert the working tree ends clean
  // (no unmerged entries). Complements the mocked arg-sequence tests above,
  // which prove WHICH git commands run but not the end-to-end git outcome.
  describe.skipIf(!GIT_AVAILABLE)("conflict resolution — real git fixture round-trip", () => {
    const mgr = new GitManager({}); // execGitImpl=null → real `git`
    const ws = (cwd: string) => ({ id: "ws", cwd, kind: "terminal" as const });
    // Run real git in the fixture; throws on non-zero exit (callers catch the
    // expected merge-conflict failure).
    const rg = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
    const unmerged = (cwd: string) => rg(cwd, ["ls-files", "-u"]).trim();

    async function initRepo(prefix: string): Promise<{ root: string; branch: string }> {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
      tempPaths.push(root);
      rg(root, ["init", "-q"]);
      rg(root, ["config", "user.email", "t@example.com"]);
      rg(root, ["config", "user.name", "Test"]);
      rg(root, ["config", "commit.gpgsign", "false"]);
      rg(root, ["config", "core.autocrlf", "false"]); // deterministic content cross-platform
      await fs.writeFile(path.join(root, "app.txt"), "base\ncommon\n", "utf8");
      rg(root, ["add", "-A"]);
      rg(root, ["commit", "-q", "-m", "base"]);
      const branch = rg(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
      return { root, branch };
    }

    // base → feature edits app.txt → base-branch edits the same line → merge conflicts.
    async function makeBothModifiedRepo(): Promise<string> {
      const { root, branch } = await initRepo("strideterm-git-bothmod-");
      rg(root, ["checkout", "-q", "-b", "feature"]);
      await fs.writeFile(path.join(root, "app.txt"), "theirs\ncommon\n", "utf8");
      rg(root, ["commit", "-q", "-am", "feature edit"]);
      rg(root, ["checkout", "-q", branch]);
      await fs.writeFile(path.join(root, "app.txt"), "ours\ncommon\n", "utf8");
      rg(root, ["commit", "-q", "-am", "base-branch edit"]);
      try {
        rg(root, ["merge", "--no-edit", "feature"]);
      } catch {
        /* expected: conflict in app.txt */
      }
      return root;
    }

    test("locks and audits conflict resolution and undo success or failure once per request", async () => {
      const entries: Record<string, unknown>[] = [];
      const auditMgr = new GitManager({ gitAuditLogStore: { logEntry: (entry) => entries.push(entry) } });
      const root = await makeBothModifiedRepo();
      const workspace = ws(root);

      expect((await auditMgr.resolveConflict(workspace, { filePath: "app.txt", mode: "ours" })).ok).toBe(true);
      expect((await auditMgr.unresolveConflict(workspace, { filePath: "app.txt" })).ok).toBe(true);
      expect((await auditMgr.resolveConflict(workspace, { filePath: "missing.txt", mode: "ours" })).ok).toBe(false);
      expect((await auditMgr.unresolveConflict(workspace, { filePath: "missing.txt" })).ok).toBe(false);

      expect(entries.map((entry) => [entry.operation, entry.category, entry.success])).toEqual([
        ["gitResolve-conflict", "write", true],
        ["gitUnresolve-conflict", "write", true],
        ["gitResolve-conflict", "write", false],
        ["gitUnresolve-conflict", "write", false],
      ]);
      expect(entries.every((entry) => entry.connectionId === "system-ws")).toBe(true);
      expect(entries.every((entry) => entry.rootPath === root)).toBe(true);
    });

    test("rejects traversal paths in conflict reads and writes", async () => {
      const entries: Record<string, unknown>[] = [];
      const auditMgr = new GitManager({ gitAuditLogStore: { logEntry: (entry) => entries.push(entry) } });
      const root = await makeBothModifiedRepo();
      const workspace = ws(root);
      const outsidePath = path.join(root, "..", `${path.basename(root)}-outside.txt`);
      await fs.writeFile(outsidePath, "keep this file outside the repository\n", "utf8");

      try {
        const outsideRelativePath = `../${path.basename(outsidePath)}`;
        expect((await auditMgr.conflictDetail(workspace, { filePath: outsideRelativePath })).ok).toBe(false);
        expect(
          (
            await auditMgr.resolveConflict(workspace, {
              filePath: outsideRelativePath,
              mode: "manual",
              content: "must not escape the repository\n",
            })
          ).ok,
        ).toBe(false);
        expect((await auditMgr.unresolveConflict(workspace, { filePath: outsideRelativePath })).ok).toBe(false);
        expect(await fs.readFile(outsidePath, "utf8")).toBe("keep this file outside the repository\n");
        expect(entries.map((entry) => [entry.operation, entry.success])).toEqual([
          ["gitResolve-conflict", false],
          ["gitUnresolve-conflict", false],
        ]);
        expect(entries.every((entry) => entry.rootPath === root)).toBe(true);
      } finally {
        await fs.rm(outsidePath, { force: true });
      }
    });

    test("lists a both-modified conflict and reads its three stages", async () => {
      const root = await makeBothModifiedRepo();
      const list = await mgr.listConflicts(ws(root));
      expect(list.ok).toBe(true);
      const entries = list.entries as Array<{ path: string; conflictType: string }>;
      expect(entries.some((e) => e.path === "app.txt" && e.conflictType === "both-modified")).toBe(true);

      const detail = await mgr.conflictDetail(ws(root), { filePath: "app.txt" });
      expect(detail.ok).toBe(true);
      expect(String(detail.base)).toContain("base");
      expect(String(detail.ours)).toContain("ours");
      expect(String(detail.theirs)).toContain("theirs");
    });

    test("mode=ours resolves to our version and leaves no unmerged entries", async () => {
      const root = await makeBothModifiedRepo();
      const res = await mgr.resolveConflict(ws(root), { filePath: "app.txt", mode: "ours" });
      expect(res.ok).toBe(true);
      expect(await fs.readFile(path.join(root, "app.txt"), "utf8")).toContain("ours");
      expect(unmerged(root)).toBe(""); // clean
    });

    test("mode=theirs resolves to their version and leaves no unmerged entries", async () => {
      const root = await makeBothModifiedRepo();
      const res = await mgr.resolveConflict(ws(root), { filePath: "app.txt", mode: "theirs" });
      expect(res.ok).toBe(true);
      expect(await fs.readFile(path.join(root, "app.txt"), "utf8")).toContain("theirs");
      expect(unmerged(root)).toBe("");
    });

    test("mode=manual writes merged content, stages it, and the merge commits clean", async () => {
      const root = await makeBothModifiedRepo();
      const merged = "merged result\ncommon\n";
      const res = await mgr.resolveConflict(ws(root), { filePath: "app.txt", mode: "manual", content: merged });
      expect(res.ok).toBe(true);
      expect(await fs.readFile(path.join(root, "app.txt"), "utf8")).toBe(merged);
      expect(unmerged(root)).toBe("");
      // Drive the operation to completion — committing the merge succeeds and the tree is clean.
      rg(root, ["commit", "-q", "--no-edit"]);
      expect(rg(root, ["status", "--porcelain"]).trim()).toBe("");
    });

    test("unresolveConflict restores conflict markers (Undo)", async () => {
      const root = await makeBothModifiedRepo();
      await mgr.resolveConflict(ws(root), { filePath: "app.txt", mode: "ours" });
      expect(unmerged(root)).toBe("");
      const undo = await mgr.unresolveConflict(ws(root), { filePath: "app.txt" });
      expect(undo.ok).toBe(true);
      expect(unmerged(root)).not.toBe(""); // unmerged again
      expect(await fs.readFile(path.join(root, "app.txt"), "utf8")).toContain("<<<<<<<");
    });

    test("mode=delete resolves a modify/delete conflict cleanly", async () => {
      const { root, branch } = await initRepo("strideterm-git-del-");
      rg(root, ["checkout", "-q", "-b", "feature"]);
      rg(root, ["rm", "-q", "app.txt"]);
      rg(root, ["commit", "-q", "-m", "delete on feature"]);
      rg(root, ["checkout", "-q", branch]);
      await fs.writeFile(path.join(root, "app.txt"), "modified\ncommon\n", "utf8");
      rg(root, ["commit", "-q", "-am", "modify on base branch"]);
      try {
        rg(root, ["merge", "--no-edit", "feature"]);
      } catch {
        /* expected: modify/delete conflict */
      }
      expect(unmerged(root)).not.toBe(""); // sanity: a real conflict exists
      const res = await mgr.resolveConflict(ws(root), { filePath: "app.txt", mode: "delete" });
      expect(res.ok).toBe(true);
      expect(unmerged(root)).toBe(""); // resolved via git rm — clean
    });
  });

  // Reviewer's regressions for the scoped-commit failure paths: a failing safety
  // check (HEAD resolution, conflict probe, rename probe) or a concurrent HEAD
  // move must ABORT rather than proceed as if the repo were in a safe state.
  // Mocked so the failure of a specific git call can be injected deterministically.
  describe("commitAll — scoped-commit safety aborts (mocked)", () => {
    const REPO = "/repo";
    const ok = { stdout: "", stderr: "" };

    test("aborts when HEAD can't be resolved (not a confirmed unborn branch)", async () => {
      // git is operational (git-dir resolves) but HEAD neither resolves to a
      // commit NOR is a valid symbolic ref → must not fall back to an empty tree.
      const mgr = new GitManager({
        execGitImpl: createExecMock({
          [`${REPO}::ls-files --unmerged`]: ok,
          [`${REPO}::rev-parse --git-dir`]: { stdout: ".git\n", stderr: "" },
          [`${REPO}::rev-parse --verify --quiet HEAD`]: new Error("transient"),
          [`${REPO}::symbolic-ref --quiet HEAD`]: new Error("transient"),
        }),
      });
      const res = await mgr.commitAll({ id: "ws", cwd: REPO }, { message: "m", paths: ["a.txt"] });
      expect(res.ok).toBe(false);
      expect(String(res.summary)).toMatch(/resolve HEAD/i);
    });

    test("aborts when rev-parse HEAD fails operationally even though HEAD is a real branch", async () => {
      // The P1 finding: an operational rev-parse failure yields no sha, but
      // symbolic-ref still resolves on ANY normal branch. Treating that as unborn
      // would build an empty base tree and drop every unselected tracked file. A
      // `fatal:` on stderr is operational — not the clean "no such ref" of an
      // unborn branch — so it must abort, not fall back to the empty tree.
      const mgr = new GitManager({
        execGitImpl: createExecMock({
          [`${REPO}::ls-files --unmerged`]: ok,
          [`${REPO}::rev-parse --git-dir`]: { stdout: ".git\n", stderr: "" },
          [`${REPO}::rev-parse --verify --quiet HEAD`]: new Error("fatal: unable to read HEAD"),
          [`${REPO}::symbolic-ref --quiet HEAD`]: { stdout: "refs/heads/main\n", stderr: "" },
        }),
      });
      const res = await mgr.commitAll({ id: "ws", cwd: REPO }, { message: "m", paths: ["a.txt"] });
      expect(res.ok).toBe(false);
      expect(String(res.summary)).toMatch(/resolve HEAD/i);
    });

    test("aborts when the conflict probe (ls-files) fails", async () => {
      const mgr = new GitManager({
        execGitImpl: createExecMock({ [`${REPO}::ls-files --unmerged`]: new Error("io") }),
      });
      const res = await mgr.commitAll({ id: "ws", cwd: REPO }, { message: "m", paths: ["a.txt"] });
      expect(res.ok).toBe(false);
      expect(String(res.summary)).toMatch(/conflicts/i);
    });

    test("aborts when the rename probe (git status) fails", async () => {
      const mgr = new GitManager({
        execGitImpl: createExecMock({
          [`${REPO}::ls-files --unmerged`]: ok,
          [`${REPO}::rev-parse --git-dir`]: { stdout: ".git\n", stderr: "" },
          [`${REPO}::status --porcelain=v2`]: new Error("io"),
        }),
      });
      const res = await mgr.commitAll(
        { id: "ws", cwd: REPO },
        { message: "m", paths: ["new.txt"], previousPaths: ["old.txt"] },
      );
      expect(res.ok).toBe(false);
      expect(String(res.summary)).toMatch(/rename status/i);
    });

    test("aborts when HEAD moves between the tree snapshot and the commit", async () => {
      // rev-parse HEAD returns a different sha on the second read (a concurrent
      // op advanced HEAD). The commit must NOT run — asserted by the mock, which
      // has no mapping for a `commit` call and would throw if it were reached.
      let headReads = 0;
      const impl = vi.fn(async (_cwd: string, args: string[]) => {
        const key = args.join(" ");
        const sub = args[0] === "--literal-pathspecs" ? args[1] : args[0];
        if (key === "ls-files --unmerged") return ok;
        if (key === "rev-parse --git-dir") return { stdout: ".git\n", stderr: "" };
        if (key === "symbolic-ref --quiet HEAD") return { stdout: "refs/heads/main\n", stderr: "" };
        if (key === "rev-parse --verify --quiet HEAD") {
          headReads += 1;
          return { stdout: `${headReads === 1 ? "sha1" : "sha2"}\n`, stderr: "" };
        }
        if (sub === "read-tree" || sub === "rm" || sub === "add") return ok;
        throw { stdout: "", stderr: `Unexpected git call: ${key}` };
      });
      const mgr = new GitManager({ execGitImpl: impl });
      const res = await mgr.commitAll({ id: "ws", cwd: REPO }, { message: "m", paths: ["gone.txt"] });
      expect(res.ok).toBe(false);
      expect(String(res.summary)).toMatch(/HEAD changed/i);
    });

    // The residual race the pre-commit re-check can't cover: HEAD is stable when
    // we snapshot it AND when we re-check, but an external op moves it in the
    // window before `git commit` reads HEAD, so the new commit is parented on the
    // moved HEAD (H1) instead of our base (H0). We DETECT that (the new tip's
    // parent ≠ our base) and surface it for review — deliberately WITHOUT rewriting
    // history (no update-ref), because reliably identifying our own commit is
    // impossible post-hoc and any auto-rollback risks clobbering a foreign commit.
    test("detects a HEAD move in the commit window and surfaces it for review without rewriting history", async () => {
      const H0 = "0".repeat(40); // our snapshot base
      const H1 = "1".repeat(40); // where an external op moved HEAD mid-commit
      const C = "c".repeat(40); // our new (off-base) commit
      const REF = "refs/heads/main";
      const calls: string[][] = [];
      let headReads = 0;
      const impl = vi.fn(async (_cwd: string, args: string[]) => {
        calls.push(args);
        const key = args.join(" ");
        const sub = args[0] === "--literal-pathspecs" ? args[1] : args[0];
        if (key === "ls-files --unmerged") return ok;
        if (key === "rev-parse --git-dir") return { stdout: ".git\n", stderr: "" };
        if (key === "symbolic-ref --quiet HEAD") return { stdout: `${REF}\n`, stderr: "" };
        // Snapshot (#1) and pre-commit re-check (#2) both see H0 — the guard
        // passes and we commit; the post-commit read (#3) is our new commit C.
        if (key === "rev-parse --verify --quiet HEAD") {
          headReads += 1;
          return { stdout: `${headReads <= 2 ? H0 : C}\n`, stderr: "" };
        }
        // C's real parent is H1: HEAD moved between the re-check and git commit.
        if (key === `rev-parse --verify --quiet ${C}^`) return { stdout: `${H1}\n`, stderr: "" };
        if (sub === "read-tree" || sub === "add" || sub === "rm") return ok;
        if (key === "commit -m scoped") return { stdout: `[main ${C.slice(0, 7)}] scoped\n`, stderr: "" };
        throw { stdout: "", stderr: `Unexpected git call: ${key}` };
      });
      const mgr = new GitManager({ execGitImpl: impl });
      const res = await mgr.commitAll({ id: "ws", cwd: REPO }, { message: "scoped", paths: ["mod.txt"] });
      expect(res.ok).toBe(false);
      expect(String(res.summary)).toMatch(/HEAD moved|review the latest commit/i);
      // Never rewrites history: no update-ref (nor write-tree) is ever attempted,
      // so a concurrent/foreign commit can never be clobbered.
      expect(calls.some((a) => a[0] === "update-ref")).toBe(false);
      expect(calls.some((a) => a[0] === "write-tree")).toBe(false);
    });
  });

  // Real-repo round-trip for the scoped (path-selected) commit. Mocked arg tests
  // can't catch that `git add` rejects a deleted/renamed-away pathspec, so this
  // drives modify + delete + rename + untracked through actual git and asserts
  // the committed tree and the untouched leftovers.
  describe.skipIf(!GIT_AVAILABLE)("commitAll — real git fixture round-trip", () => {
    const mgr = new GitManager({}); // execGitImpl=null → real git
    const rg = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

    async function initRepo(): Promise<string> {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-commit-"));
      tempPaths.push(root);
      rg(root, ["init", "-q"]);
      rg(root, ["config", "user.email", "t@example.com"]);
      rg(root, ["config", "user.name", "Test"]);
      rg(root, ["config", "commit.gpgsign", "false"]);
      rg(root, ["config", "core.autocrlf", "false"]);
      for (const f of ["mod.txt", "del.txt", "ren_old.txt", "other.txt"]) {
        await fs.writeFile(path.join(root, f), `${f}\n`, "utf8");
      }
      rg(root, ["add", "-A"]);
      rg(root, ["commit", "-q", "-m", "base"]);
      return root;
    }

    const tree = (root: string) =>
      rg(root, ["ls-tree", "-r", "--name-only", "HEAD"])
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);

    test("scoped commit handles modify/delete/rename/untracked and leaves other files", async () => {
      const root = await initRepo();
      await fs.writeFile(path.join(root, "mod.txt"), "changed\n", "utf8");
      await fs.rm(path.join(root, "del.txt")); // unstaged deletion
      rg(root, ["mv", "ren_old.txt", "ren_new.txt"]); // staged rename
      await fs.writeFile(path.join(root, "untr.txt"), "new\n", "utf8"); // untracked
      await fs.writeFile(path.join(root, "other.txt"), "unrelated\n", "utf8"); // must stay uncommitted

      // The UI passes selected new paths and the rename's previousPath SEPARATELY.
      const res = await mgr.commitAll(
        { id: "ws", cwd: root },
        {
          message: "scoped",
          paths: ["mod.txt", "del.txt", "untr.txt", "ren_new.txt"],
          previousPaths: ["ren_old.txt"],
        },
      );
      expect(res.ok).toBe(true);

      const head = tree(root);
      expect(head).toContain("mod.txt");
      expect(head).toContain("untr.txt");
      expect(head).toContain("ren_new.txt");
      expect(head).toContain("other.txt"); // present at base content, not the edit
      expect(head).not.toContain("del.txt"); // deletion committed
      expect(head).not.toContain("ren_old.txt"); // renamed away

      expect(rg(root, ["show", "HEAD:mod.txt"])).toContain("changed");
      expect(rg(root, ["show", "HEAD:other.txt"])).not.toContain("unrelated");
      // The unrelated edit is still pending in the working tree (unstaged modify).
      expect(rg(root, ["status", "--porcelain"]).trim()).toBe("M other.txt");
    });

    // Reviewer's regression: a staged rename's old name RECREATED as an unselected
    // file must commit as a real RENAME (HEAD loses the old name) with a clean
    // index — not a copy, and not sweeping in the recreated file.
    test("commits a rename (not a copy) and leaves a recreated old name untracked", async () => {
      const root = await initRepo();
      rg(root, ["mv", "ren_old.txt", "ren_new.txt"]); // staged rename
      await fs.writeFile(path.join(root, "ren_old.txt"), "RECREATED\n", "utf8"); // unselected, back on disk

      const res = await mgr.commitAll(
        { id: "ws", cwd: root },
        { message: "rename only", paths: ["ren_new.txt"], previousPaths: ["ren_old.txt"] },
      );
      expect(res.ok).toBe(true);

      const head = tree(root);
      expect(head).toContain("ren_new.txt");
      expect(head).not.toContain("ren_old.txt"); // a real rename — old name gone from HEAD
      expect(rg(root, ["show", "HEAD:ren_new.txt"])).toContain("ren_old"); // renamed content preserved
      // Clean index: the ONLY leftover is the untracked recreated file (no dangling
      // staged deletion, no committed recreated body).
      expect(rg(root, ["status", "--porcelain"]).trim()).toBe("?? ren_old.txt");
      expect(await fs.readFile(path.join(root, "ren_old.txt"), "utf8")).toBe("RECREATED\n");
    });

    // Reviewer's regression: when the user checks BOTH the rename target and the
    // recreated old name, the old name is an explicit selection and must be
    // committed with its new content — not swept out by the rename's delete side.
    test("commits both the rename target and an explicitly selected recreated old name", async () => {
      const root = await initRepo();
      rg(root, ["mv", "ren_old.txt", "ren_new.txt"]); // staged rename
      await fs.writeFile(path.join(root, "ren_old.txt"), "RECREATED\n", "utf8"); // recreated AND selected

      const res = await mgr.commitAll(
        { id: "ws", cwd: root },
        { message: "rename + recreated", paths: ["ren_new.txt", "ren_old.txt"], previousPaths: ["ren_old.txt"] },
      );
      expect(res.ok).toBe(true);

      const head = tree(root);
      expect(head).toContain("ren_new.txt");
      expect(head).toContain("ren_old.txt"); // explicitly selected — NOT dropped
      expect(rg(root, ["show", "HEAD:ren_new.txt"])).toContain("ren_old"); // original body under the new name
      expect(rg(root, ["show", "HEAD:ren_old.txt"])).toContain("RECREATED"); // recreated body committed
      expect(rg(root, ["status", "--porcelain"]).trim()).toBe(""); // clean index and tree
    });

    // Reviewer's regression: `previousPaths` is removed from the commit, so a
    // stale snapshot or a forged request listing a normal tracked file there must
    // NOT delete it — only paths git confirms as a rename old-name may be removed.
    test("ignores a previousPath that isn't a current rename old-name", async () => {
      const root = await initRepo();
      await fs.writeFile(path.join(root, "mod.txt"), "changed\n", "utf8");

      const res = await mgr.commitAll(
        { id: "ws", cwd: root },
        // other.txt is a plain tracked file with no rename — it must survive.
        { message: "scoped", paths: ["mod.txt"], previousPaths: ["other.txt"] },
      );
      expect(res.ok).toBe(true);

      const head = tree(root);
      expect(head).toContain("mod.txt");
      expect(head).toContain("other.txt"); // NOT dropped by the bogus previousPath
      expect(rg(root, ["show", "HEAD:mod.txt"])).toContain("changed");
      expect(rg(root, ["show", "HEAD:other.txt"])).toContain("other.txt"); // original content intact
    });

    // Reviewer's regression: two scoped commits building temp indexes from the
    // same HEAD would parent the second's stale tree on the first's new HEAD and
    // silently revert it. Per-repo serialization must keep both commits' files.
    test("serializes concurrent scoped commits so neither reverts the other", async () => {
      const root = await initRepo();
      await fs.writeFile(path.join(root, "mod.txt"), "AAA\n", "utf8");
      await fs.writeFile(path.join(root, "other.txt"), "BBB\n", "utf8");

      const [r1, r2] = await Promise.all([
        mgr.commitAll({ id: "ws", cwd: root }, { message: "c1", paths: ["mod.txt"] }),
        mgr.commitAll({ id: "ws", cwd: root }, { message: "c2", paths: ["other.txt"] }),
      ]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);

      // Both edits are in the final HEAD — neither commit reverted the other.
      expect(rg(root, ["show", "HEAD:mod.txt"])).toContain("AAA");
      expect(rg(root, ["show", "HEAD:other.txt"])).toContain("BBB");
      expect(rg(root, ["rev-list", "--count", "HEAD"]).trim()).toBe("3"); // base + two commits
    });

    // Confirms the unborn-branch path still works after tightening HEAD detection
    // (only a positive unborn signal — a symbolic ref with no commit — uses the
    // empty base tree; operational failures abort instead).
    test("scoped commit works on an unborn branch (first commit)", async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-unborn-"));
      tempPaths.push(root);
      rg(root, ["init", "-q"]);
      rg(root, ["config", "user.email", "t@example.com"]);
      rg(root, ["config", "user.name", "Test"]);
      rg(root, ["config", "commit.gpgsign", "false"]);
      await fs.writeFile(path.join(root, "a.txt"), "A\n", "utf8");
      await fs.writeFile(path.join(root, "b.txt"), "B\n", "utf8");

      const res = await mgr.commitAll({ id: "ws", cwd: root }, { message: "first", paths: ["a.txt"] });
      expect(res.ok).toBe(true);
      expect(tree(root)).toEqual(["a.txt"]); // only the selected file is in the first commit
      expect(rg(root, ["status", "--porcelain"]).trim()).toBe("?? b.txt"); // b.txt still untracked
    });

    // Reviewer's regression: onDisk must inspect the directory ENTRY (lstat), not
    // follow the link (existsSync). A dangling symlink points at a missing target,
    // so existsSync reads it as absent and would commit a deletion / skip the add.
    // POSIX-only: creating symlinks on Windows needs elevation and mode bits differ.
    test.skipIf(process.platform === "win32")(
      "commits a new dangling symlink as a symlink, not a deletion",
      async () => {
        const root = await initRepo();
        await fs.symlink("missing-target", path.join(root, "link")); // untracked, dangling

        const res = await mgr.commitAll({ id: "ws", cwd: root }, { message: "add dangling symlink", paths: ["link"] });
        expect(res.ok).toBe(true);

        expect(tree(root)).toContain("link");
        expect(rg(root, ["ls-tree", "HEAD", "link"])).toContain("120000"); // symlink mode, not a deletion
        expect(rg(root, ["show", "HEAD:link"]).trim()).toBe("missing-target"); // link body = the missing target
      },
    );

    // Reviewer's regression: a pre-commit hook inherits the temp GIT_INDEX_FILE
    // and can `git add` files beyond the selection. They land in the commit, so
    // the real-index reconcile must cover them too (via the commit's actual diff)
    // — otherwise the hook-added path lingers as a phantom reverse-staged change.
    // POSIX-only: hook execution + chmod +x differ on Windows.
    test.skipIf(process.platform === "win32")(
      "reconciles the real index for files a pre-commit hook adds to the commit",
      async () => {
        const root = await initRepo();
        const hook = path.join(root, ".git", "hooks", "pre-commit");
        // Stage an extra tracked file into whatever index is active (the temp
        // index, via inherited GIT_INDEX_FILE), reproducing the finding.
        await fs.writeFile(hook, "#!/bin/sh\nprintf 'hooked\\n' > other.txt\ngit add other.txt\n", "utf8");
        await fs.chmod(hook, 0o755);

        await fs.writeFile(path.join(root, "mod.txt"), "changed\n", "utf8");
        const res = await mgr.commitAll({ id: "ws", cwd: root }, { message: "scoped + hook", paths: ["mod.txt"] });
        expect(res.ok).toBe(true);

        // The hook's file is in the commit...
        expect(tree(root)).toContain("other.txt");
        expect(rg(root, ["show", "HEAD:other.txt"])).toContain("hooked");
        // ...and the real index was reconciled to it: no phantom reverse-staged
        // entry for other.txt. Worktree == committed content, so it's fully clean.
        expect(rg(root, ["status", "--porcelain"]).trim()).toBe("");
      },
    );

    test("isolates the commit from unselected staged changes (temp index)", async () => {
      const root = await initRepo();
      await fs.writeFile(path.join(root, "mod.txt"), "changed\n", "utf8"); // selected, unstaged
      await fs.writeFile(path.join(root, "other.txt"), "staged edit\n", "utf8");
      rg(root, ["add", "other.txt"]); // UNSELECTED but pre-staged

      const res = await mgr.commitAll({ id: "ws", cwd: root }, { message: "only mod", paths: ["mod.txt"] });
      expect(res.ok).toBe(true);

      expect(rg(root, ["show", "HEAD:mod.txt"])).toContain("changed");
      expect(rg(root, ["show", "HEAD:other.txt"])).not.toContain("staged edit"); // other.txt NOT committed
      // The unselected file's staged edit is still staged after the commit.
      expect(rg(root, ["diff", "--cached", "--name-only"]).trim()).toBe("other.txt");
    });

    test("rejects an explicitly-scoped commit with no valid paths without touching HEAD", async () => {
      const root = await initRepo();
      await fs.writeFile(path.join(root, "mod.txt"), "changed\n", "utf8");
      const before = rg(root, ["rev-parse", "HEAD"]).trim();
      const res = await mgr.commitAll({ id: "ws", cwd: root }, { message: "scoped empty", paths: [] });
      expect(res.ok).toBe(false);
      expect(rg(root, ["rev-parse", "HEAD"]).trim()).toBe(before); // nothing committed
      expect(rg(root, ["status", "--porcelain"])).toContain("mod.txt"); // change still pending
    });

    test("commits a lone deletion (empty stage list) without a pathspec error", async () => {
      const root = await initRepo();
      rg(root, ["rm", "-q", "del.txt"]); // staged deletion → nothing exists on disk to `git add`
      const res = await mgr.commitAll({ id: "ws", cwd: root }, { message: "del only", paths: ["del.txt"] });
      expect(res.ok).toBe(true);
      expect(tree(root)).not.toContain("del.txt");
      expect(rg(root, ["status", "--porcelain"]).trim()).toBe("");
    });

    test("commits the whole tree when no paths are given", async () => {
      const root = await initRepo();
      await fs.writeFile(path.join(root, "mod.txt"), "changed\n", "utf8");
      await fs.writeFile(path.join(root, "other.txt"), "changed too\n", "utf8");
      const res = await mgr.commitAll({ id: "ws", cwd: root }, { message: "all" });
      expect(res.ok).toBe(true);
      expect(rg(root, ["status", "--porcelain"]).trim()).toBe("");
    });

    // Reviewer's regression: a scoped commit builds its tree from HEAD in a temp
    // index, so `git commit` here wouldn't see the merge state — it would create
    // the merge commit with ONLY the selected paths and drop everything else the
    // merge staged. Must be refused even when conflicts are already resolved and
    // staged (unmerged index is empty; only the MERGE_HEAD marker remains).
    test("refuses a scoped commit while a merge is in progress", async () => {
      const root = await initRepo();
      const main = rg(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
      rg(root, ["checkout", "-q", "-b", "feature"]);
      await fs.writeFile(path.join(root, "mod.txt"), "feature\n", "utf8");
      rg(root, ["commit", "-aqm", "feature edit"]);
      rg(root, ["checkout", "-q", main]);
      await fs.writeFile(path.join(root, "mod.txt"), "mainline\n", "utf8");
      rg(root, ["commit", "-aqm", "main edit"]);
      try {
        rg(root, ["merge", "feature"]); // conflicts on mod.txt
      } catch {
        /* expected */
      }
      await fs.writeFile(path.join(root, "mod.txt"), "resolved\n", "utf8");
      rg(root, ["add", "mod.txt"]); // conflict resolved & staged — no unmerged entries remain
      await fs.writeFile(path.join(root, "other.txt"), "unrelated\n", "utf8"); // the file we try to sneak in

      const before = rg(root, ["rev-parse", "HEAD"]).trim();
      const res = await mgr.commitAll({ id: "ws", cwd: root }, { message: "sneak", paths: ["other.txt"] });
      expect(res.ok).toBe(false);
      expect(String(res.summary)).toMatch(/in progress/i);
      expect(rg(root, ["rev-parse", "HEAD"]).trim()).toBe(before); // nothing committed
      expect(rg(root, ["rev-parse", "--verify", "MERGE_HEAD"]).trim()).toBeTruthy(); // merge still pending
    });

    // Reviewer's regression: conflicts left by `git stash apply` leave unmerged
    // index entries but NO operation in progress (no MERGE_HEAD), so the marker
    // check alone wouldn't catch them — the unmerged-index check must.
    test("refuses a scoped commit while the index has unresolved conflicts (no operation)", async () => {
      const root = await initRepo();
      await fs.writeFile(path.join(root, "mod.txt"), "stashed\n", "utf8");
      rg(root, ["stash", "push", "-q", "--", "mod.txt"]); // working tree back to base, clean
      // Commit a diverging change to the same file so the tree is clean but the
      // stash no longer applies cleanly — `stash apply` then 3-way merges and
      // conflicts (unmerged index) WITHOUT starting a tracked operation.
      await fs.writeFile(path.join(root, "mod.txt"), "committed\n", "utf8");
      rg(root, ["commit", "-aqm", "diverge mod.txt"]);
      try {
        rg(root, ["stash", "apply"]); // conflicts on mod.txt, no MERGE_HEAD
      } catch {
        /* expected */
      }
      await fs.writeFile(path.join(root, "other.txt"), "unrelated\n", "utf8");

      const before = rg(root, ["rev-parse", "HEAD"]).trim();
      const res = await mgr.commitAll({ id: "ws", cwd: root }, { message: "sneak", paths: ["other.txt"] });
      expect(res.ok).toBe(false);
      expect(String(res.summary)).toMatch(/conflicts/i);
      expect(rg(root, ["rev-parse", "HEAD"]).trim()).toBe(before); // nothing committed
      expect(() => rg(root, ["rev-parse", "--verify", "MERGE_HEAD"])).toThrow(); // no operation, yet refused
    });

    // Reviewer's regression: the post-commit index reconcile is best-effort. When
    // it can't run (locked index), the commit still lands but the result must warn
    // rather than report an unqualified clean success. The commit uses a temp
    // index, so a stale .git/index.lock blocks only the reconcile `git reset`.
    test("commits with a warning when the index can't be reconciled", async () => {
      const root = await initRepo();
      await fs.writeFile(path.join(root, "mod.txt"), "changed\n", "utf8");
      await fs.writeFile(path.join(root, ".git", "index.lock"), "", "utf8"); // simulate a locked index

      const res = await mgr.commitAll({ id: "ws", cwd: root }, { message: "locked", paths: ["mod.txt"] });
      expect(res.ok).toBe(true); // temp-index commit still lands
      expect(tree(root)).toContain("mod.txt");
      expect(rg(root, ["show", "HEAD:mod.txt"])).toContain("changed");
      expect((res.warnings as string[]).length).toBeGreaterThan(0); // caller is warned about the stale index

      await fs.rm(path.join(root, ".git", "index.lock"), { force: true });
    });
  });

  describe.skipIf(!GIT_AVAILABLE)("index operations — real git fixture round-trip", () => {
    const mgr = new GitManager({});
    const rg = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
    async function initRepo(): Promise<string> {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-index-"));
      tempPaths.push(root);
      rg(root, ["init", "-q"]);
      rg(root, ["config", "user.email", "t@example.com"]);
      rg(root, ["config", "user.name", "Test"]);
      rg(root, ["config", "commit.gpgsign", "false"]);
      await fs.writeFile(path.join(root, "a.txt"), "base\n", "utf8");
      await fs.writeFile(path.join(root, "b.txt"), "base-b\n", "utf8");
      rg(root, ["add", "-A"]);
      rg(root, ["commit", "-q", "-m", "base"]);
      return root;
    }

    test("diffPreview carries whole sides for each scope, not only the first hunk", async () => {
      const root = await initRepo();
      const workspace = { id: "ws-sides", cwd: root, kind: "terminal" as const };
      const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
      await fs.writeFile(path.join(root, "long.txt"), `${lines.join("\n")}\n`, "utf8");
      rg(root, ["add", "-A"]);
      rg(root, ["commit", "-q", "-m", "long"]);
      const head = `${lines.join("\n")}\n`;
      const staged = head.replace("line 1\n", "line 1 staged\n");
      const worktree = staged
        .replace("line 5\n", "line 5 edited\n")
        .replace("line 40\n", "line 40\nappended far below\n");
      await fs.writeFile(path.join(root, "long.txt"), staged, "utf8");
      rg(root, ["add", "long.txt"]);
      await fs.writeFile(path.join(root, "long.txt"), worktree, "utf8");
      const lf = (text: string) => text.replace(/\r\n/g, "\n").replace(/\n$/, "");

      const unstaged = await mgr.diffPreview(workspace, { path: "long.txt" });
      expect(String(unstaged.diff).match(/^@@ /gm)).toHaveLength(2);
      expect(lf(String(unstaged.leftContent))).toBe(lf(staged));
      expect(lf(String(unstaged.rightContent))).toBe(lf(worktree));

      const stagedPreview = await mgr.diffPreview(workspace, { path: "long.txt", scope: "staged" });
      expect(lf(String(stagedPreview.leftContent))).toBe(lf(head));
      expect(lf(String(stagedPreview.rightContent))).toBe(lf(staged));
    });

    test("stage and unstage file, then commit only the real index", async () => {
      const root = await initRepo();
      const workspace = { id: "ws-index", cwd: root, kind: "terminal" as const };
      await fs.writeFile(path.join(root, "a.txt"), "staged version\n", "utf8");
      expect((await mgr.stageFile(workspace, { path: "a.txt" })).ok).toBe(true);
      await fs.writeFile(path.join(root, "a.txt"), "later worktree version\n", "utf8");
      await fs.writeFile(path.join(root, "b.txt"), "unstaged unrelated\n", "utf8");
      expect((await mgr.commitStaged(workspace, { message: "index only" })).ok).toBe(true);
      expect(rg(root, ["show", "HEAD:a.txt"]).trim()).toBe("staged version");
      expect(rg(root, ["show", "HEAD:b.txt"]).trim()).toBe("base-b");
      expect(rg(root, ["diff", "--", "a.txt"]).trim()).not.toBe("");
      expect(rg(root, ["diff", "--", "b.txt"]).trim()).not.toBe("");
      expect((await mgr.unstageFile(workspace, { path: "a.txt" })).ok).toBe(true);
      expect(rg(root, ["diff", "--cached", "--", "a.txt"]).trim()).toBe("");
    });

    test("empty index and unsafe paths are reported as failures", async () => {
      const root = await initRepo();
      const workspace = { id: "ws-index", cwd: root, kind: "terminal" as const };
      expect((await mgr.commitStaged(workspace, { message: "empty" })).ok).toBe(false);
      expect((await mgr.stageFile(workspace, { path: "../outside" })).ok).toBe(false);
      expect((await mgr.stageFile(workspace, { path: "-A" })).ok).toBe(false);
      await fs.writeFile(path.join(root, "new.txt"), "new\n", "utf8");
      expect((await mgr.stageFile(workspace, { path: "new.txt" })).ok).toBe(true);
      expect((await mgr.commitStaged(workspace, { message: "add untracked file" })).ok).toBe(true);
      expect(rg(root, ["show", "HEAD:new.txt"]).trim()).toBe("new");
    });

    test("records successful and failed index and local-tag writes in the system Git audit log", async () => {
      const entries: Record<string, unknown>[] = [];
      const auditMgr = new GitManager({ gitAuditLogStore: { logEntry: (entry) => entries.push(entry) } });
      const root = await initRepo();
      const workspace = { id: "ws-index-audit", cwd: root, kind: "terminal" as const };
      await fs.writeFile(path.join(root, "a.txt"), "staged for audit\n", "utf8");

      expect((await auditMgr.stageFile(workspace, { path: "a.txt" })).ok).toBe(true);
      expect((await auditMgr.unstageFile(workspace, { path: "a.txt" })).ok).toBe(true);
      expect((await auditMgr.stageFile(workspace, { path: "a.txt" })).ok).toBe(true);
      expect((await auditMgr.commitStaged(workspace, { message: "audited index commit" })).ok).toBe(true);
      expect((await auditMgr.commitStaged(workspace, { message: "empty index" })).ok).toBe(false);
      expect((await auditMgr.createTag(workspace, { tagName: "v1.0.0" })).ok).toBe(true);
      expect((await auditMgr.createTag(workspace, { tagName: "v1.0.0" })).ok).toBe(false);
      expect((await auditMgr.deleteTag(workspace, { tagName: "v1.0.0" })).ok).toBe(true);
      expect((await auditMgr.deleteTag(workspace, { tagName: "v-missing" })).ok).toBe(false);

      expect(entries.map((entry) => [entry.operation, entry.category, entry.success])).toEqual([
        ["gitStage-file", "write", true],
        ["gitUnstage-file", "write", true],
        ["gitStage-file", "write", true],
        ["gitCommit-staged", "write", true],
        ["gitCommit-staged", "write", false],
        ["gitCreate-tag", "write", true],
        ["gitCreate-tag", "write", false],
        ["gitDelete-tag", "write", true],
        ["gitDelete-tag", "write", false],
      ]);
      expect(entries.every((entry) => entry.connectionId === "system-ws-index-audit")).toBe(true);
      expect(entries.every((entry) => entry.rootPath === root)).toBe(true);
    });

    test("classifies bisect continuation and abort audit outcomes as writes", () => {
      const entries: Record<string, unknown>[] = [];
      const auditMgr = new GitManager({ gitAuditLogStore: { logEntry: (entry) => entries.push(entry) } });

      for (const success of [true, false]) {
        auditMgr._logGitAudit({
          type: "bisect",
          connection: null,
          success,
          workspaceId: "ws-bisect-audit",
          remoteUrl: "",
          extra: { rootPath: "/repo" },
        });
      }

      expect(entries.map((entry) => [entry.operation, entry.category, entry.success])).toEqual([
        ["gitBisect", "write", true],
        ["gitBisect", "write", false],
      ]);
      expect(entries.every((entry) => entry.rootPath === "/repo")).toBe(true);
    });

    test("records one resolved-root audit outcome for successful and failed merge/rebase writes", async () => {
      const entries: Record<string, unknown>[] = [];
      const auditMgr = new GitManager({ gitAuditLogStore: { logEntry: (entry) => entries.push(entry) } });
      const makeDivergedRepo = async (name: string) => {
        const root = await initRepo();
        const base = rg(root, ["branch", "--show-current"]).trim();
        rg(root, ["checkout", "-q", "-b", `${name}-feature`]);
        await fs.writeFile(path.join(root, `${name}-feature.txt`), "feature\n", "utf8");
        rg(root, ["add", "-A"]);
        rg(root, ["commit", "-q", "-m", `${name} feature`]);
        rg(root, ["checkout", "-q", base]);
        await fs.writeFile(path.join(root, `${name}-base.txt`), "base update\n", "utf8");
        rg(root, ["add", "-A"]);
        rg(root, ["commit", "-q", "-m", `${name} base update`]);
        rg(root, ["checkout", "-q", `${name}-feature`]);
        return { root, base, workspace: { id: `ws-${name}-audit`, cwd: root, kind: "terminal" as const } };
      };

      const mergeRepo = await makeDivergedRepo("merge");
      expect((await auditMgr.mergeIntoCurrent(mergeRepo.workspace, { baseBranch: mergeRepo.base })).ok).toBe(true);
      expect((await auditMgr.mergeIntoCurrent(mergeRepo.workspace, { baseBranch: "missing-merge-base" })).ok).toBe(
        false,
      );

      const rebaseRepo = await makeDivergedRepo("rebase");
      expect((await auditMgr.rebaseOnto(rebaseRepo.workspace, { baseBranch: rebaseRepo.base })).ok).toBe(true);
      expect((await auditMgr.rebaseOnto(rebaseRepo.workspace, { baseBranch: "missing-rebase-base" })).ok).toBe(false);

      expect(entries.map((entry) => [entry.operation, entry.category, entry.success])).toEqual([
        ["gitMerge", "write", true],
        ["gitMerge", "write", false],
        ["gitRebase", "write", true],
        ["gitRebase", "write", false],
      ]);
      expect(entries[0]).toMatchObject({ connectionId: "system-ws-merge-audit", rootPath: mergeRepo.root });
      expect(entries[1]).toMatchObject({ connectionId: "system-ws-merge-audit", rootPath: mergeRepo.root });
      expect(entries[2]).toMatchObject({ connectionId: "system-ws-rebase-audit", rootPath: rebaseRepo.root });
      expect(entries[3]).toMatchObject({ connectionId: "system-ws-rebase-audit", rootPath: rebaseRepo.root });
      expect(entries.every((entry) => typeof entry.durationMs === "number" && entry.durationMs >= 0)).toBe(true);
    });

    test("records a resolved-root write audit for aborting a real bisect operation", async () => {
      const entries: Record<string, unknown>[] = [];
      const auditMgr = new GitManager({ gitAuditLogStore: { logEntry: (entry) => entries.push(entry) } });
      const root = await initRepo();
      const workspace = { id: "ws-bisect-audit", cwd: root, kind: "terminal" as const };

      await fs.writeFile(path.join(root, "a.txt"), "middle\n", "utf8");
      rg(root, ["add", "-A"]);
      rg(root, ["commit", "-q", "-m", "middle"]);
      await fs.writeFile(path.join(root, "a.txt"), "tip\n", "utf8");
      rg(root, ["add", "-A"]);
      rg(root, ["commit", "-q", "-m", "tip"]);
      rg(root, ["bisect", "start"]);
      rg(root, ["bisect", "bad", "HEAD"]);
      rg(root, ["bisect", "good", "HEAD^^"]);
      expect((await auditMgr.inspectWorkspace(workspace)).operationState).toMatchObject({
        kind: "bisect",
        inProgress: true,
      });

      const result = await auditMgr.abortOperation(workspace, { rootPath: root });

      expect(result.ok).toBe(true);
      expect((await auditMgr.inspectWorkspace(workspace)).operationState).not.toMatchObject({
        kind: "bisect",
        inProgress: true,
      });
      expect(rg(root, ["status", "--porcelain"]).trim()).toBe("");
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        operation: "gitBisect",
        category: "write",
        success: true,
        rootPath: root,
        durationMs: expect.any(Number),
      });
    });

    test("records one resolved-root audit outcome for each local and remote branch mutation", async () => {
      const entries: Record<string, unknown>[] = [];
      const auditMgr = new GitManager({ gitAuditLogStore: { logEntry: (entry) => entries.push(entry) } });
      const root = await initRepo();
      const workspace = { id: "ws-branch-audit", cwd: root, kind: "terminal" as const };

      expect((await auditMgr.createBranch(workspace, { branch: "audit-feature" })).ok).toBe(true);
      expect((await auditMgr.checkoutBranch(workspace, { branch: "master" })).ok).toBe(true);
      expect((await auditMgr.renameBranch(workspace, { branch: "audit-feature", newName: "renamed-feature" })).ok).toBe(
        true,
      );
      expect((await auditMgr.deleteBranch(workspace, { branch: "renamed-feature" })).ok).toBe(true);
      expect((await auditMgr.deleteBranch(workspace, { branch: "missing-feature" })).ok).toBe(false);
      rg(root, ["remote", "add", "origin", root]);
      rg(root, ["update-ref", "refs/remotes/origin/remote-feature", "HEAD"]);
      expect((await auditMgr.checkoutRemoteBranch(workspace, { remoteBranch: "origin/remote-feature" })).ok).toBe(true);
      expect((await auditMgr.checkoutRemoteBranch(workspace, { remoteBranch: "origin/missing-feature" })).ok).toBe(
        false,
      );

      expect(entries.map((entry) => [entry.operation, entry.category, entry.success])).toEqual([
        ["gitCreate-branch", "write", true],
        ["gitCheckout", "write", true],
        ["gitRename-branch", "write", true],
        ["gitDelete-branch", "write", true],
        ["gitDelete-branch", "write", false],
        ["gitCheckout-remote", "write", true],
        ["gitCheckout-remote", "write", false],
      ]);
      expect(entries.every((entry) => entry.connectionId === "system-ws-branch-audit")).toBe(true);
      expect(entries.every((entry) => entry.rootPath === root)).toBe(true);
    });

    test("records one resolved-root audit outcome for successful and failed cherry-picks", async () => {
      const entries: Record<string, unknown>[] = [];
      const auditMgr = new GitManager({ gitAuditLogStore: { logEntry: (entry) => entries.push(entry) } });
      const root = await initRepo();
      const baseBranch = rg(root, ["branch", "--show-current"]).trim();
      rg(root, ["checkout", "-b", "cherry-source"]);
      await fs.writeFile(path.join(root, "cherry.txt"), "picked commit\n", "utf8");
      rg(root, ["add", "cherry.txt"]);
      rg(root, ["commit", "-q", "-m", "source commit"]);
      const sourceCommit = rg(root, ["rev-parse", "HEAD"]).trim();
      rg(root, ["checkout", baseBranch]);

      expect(
        (await auditMgr.cherryPick({ id: "ws-cherry-audit", cwd: root, kind: "terminal" }, { hashes: [sourceCommit] }))
          .ok,
      ).toBe(true);
      expect(
        (
          await auditMgr.cherryPick(
            { id: "ws-cherry-audit", cwd: root, kind: "terminal" },
            { hashes: ["0000000000000000000000000000000000000000"] },
          )
        ).ok,
      ).toBe(false);

      expect(entries.map((entry) => [entry.operation, entry.category, entry.success])).toEqual([
        ["gitCherry-pick", "write", true],
        ["gitCherry-pick", "write", false],
      ]);
      expect(entries.every((entry) => entry.connectionId === "system-ws-cherry-audit")).toBe(true);
      expect(entries.every((entry) => entry.rootPath === root)).toBe(true);
      expect(entries.every((entry) => typeof entry.durationMs === "number" && entry.durationMs >= 0)).toBe(true);
    });

    test("records a single resolved-root write audit outcome for History squash", async () => {
      const entries: Record<string, unknown>[] = [];
      const auditMgr = new GitManager({ gitAuditLogStore: { logEntry: (entry) => entries.push(entry) } });
      const root = await initRepo();
      await fs.writeFile(path.join(root, "a.txt"), "second commit\n", "utf8");
      rg(root, ["commit", "-q", "-am", "second commit"]);
      await fs.writeFile(path.join(root, "b.txt"), "third commit\n", "utf8");
      rg(root, ["commit", "-q", "-am", "third commit"]);
      const selected = rg(root, ["log", "-2", "--format=%H"]).trim().split(/\r?\n/u);

      expect(
        (
          await auditMgr.squashCommits(
            { id: "ws-squash-audit", cwd: root, kind: "terminal" },
            { hashes: selected, message: "squashed history" },
          )
        ).ok,
      ).toBe(true);
      expect(rg(root, ["log", "-1", "--format=%s"]).trim()).toBe("squashed history");
      expect(entries.map((entry) => [entry.operation, entry.category, entry.success])).toEqual([
        ["gitSquash", "write", true],
      ]);
      expect(entries[0].connectionId).toBe("system-ws-squash-audit");
      expect(entries[0].rootPath).toBe(root);
    });

    test("records successful and failed remote branch deletion audit outcomes", async () => {
      const entries: Record<string, unknown>[] = [];
      const auditMgr = new GitManager({ gitAuditLogStore: { logEntry: (entry) => entries.push(entry) } });
      const root = await initRepo();
      const remoteRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-git-remote-audit-"));
      tempPaths.push(remoteRoot);
      execFileSync("git", ["init", "--bare", "-q", remoteRoot]);
      const workspace = { id: "ws-remote-branch-audit", cwd: root, kind: "terminal" as const };
      rg(root, ["branch", "remote-audit"]);
      rg(root, ["remote", "add", "origin", remoteRoot]);
      rg(root, ["push", "--quiet", "origin", "remote-audit"]);

      expect((await auditMgr.deleteRemoteBranch(workspace, { branch: "remote-audit", remote: "origin" })).ok).toBe(
        true,
      );
      rg(root, ["remote", "set-url", "origin", `${remoteRoot}-missing`]);
      expect((await auditMgr.deleteRemoteBranch(workspace, { branch: "remote-audit", remote: "origin" })).ok).toBe(
        false,
      );

      expect(entries.map((entry) => [entry.operation, entry.category, entry.success])).toEqual([
        ["gitDelete-remote-branch", "write", true],
        ["gitDelete-remote-branch", "write", false],
      ]);
      expect(entries.every((entry) => entry.connectionId === "system-ws-remote-branch-audit")).toBe(true);
      expect(entries.every((entry) => entry.rootPath === root)).toBe(true);
    });

    test("records successful and failed remote tag write audit outcomes", async () => {
      const entries: Record<string, unknown>[] = [];
      const auditMgr = new GitManager({ gitAuditLogStore: { logEntry: (entry) => entries.push(entry) } });
      const root = await initRepo();
      const remoteRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-git-tag-remote-audit-"));
      tempPaths.push(remoteRoot);
      execFileSync("git", ["init", "--bare", "-q", remoteRoot]);
      const workspace = { id: "ws-remote-tag-audit", cwd: root, kind: "terminal" as const };
      rg(root, ["tag", "v-audit"]);
      rg(root, ["remote", "add", "origin", remoteRoot]);

      expect((await auditMgr.pushTag(workspace, { tagName: "v-audit" })).ok).toBe(true);
      expect((await auditMgr.pushAllTags(workspace)).ok).toBe(true);
      expect((await auditMgr.deleteRemoteTag(workspace, { tagName: "v-audit" })).ok).toBe(true);
      rg(root, ["remote", "set-url", "origin", `${remoteRoot}-missing`]);
      expect((await auditMgr.pushTag(workspace, { tagName: "v-audit" })).ok).toBe(false);
      expect((await auditMgr.pushAllTags(workspace)).ok).toBe(false);
      expect((await auditMgr.deleteRemoteTag(workspace, { tagName: "v-audit" })).ok).toBe(false);

      expect(entries.map((entry) => [entry.operation, entry.category, entry.success])).toEqual([
        ["gitPush-tag", "write", true],
        ["gitPush-all-tags", "write", true],
        ["gitDelete-remote-tag", "write", true],
        ["gitPush-tag", "write", false],
        ["gitPush-all-tags", "write", false],
        ["gitDelete-remote-tag", "write", false],
      ]);
      expect(entries.every((entry) => entry.connectionId === "system-ws-remote-tag-audit")).toBe(true);
      expect(entries.every((entry) => entry.rootPath === root)).toBe(true);
    });

    test("records scoped commit success and rejection in the system Git audit log", async () => {
      const entries: Record<string, unknown>[] = [];
      const auditMgr = new GitManager({ gitAuditLogStore: { logEntry: (entry) => entries.push(entry) } });
      const root = await initRepo();
      const workspace = { id: "ws-commit-all-audit", cwd: root, kind: "terminal" as const };
      await fs.writeFile(path.join(root, "a.txt"), "committed change\n", "utf8");

      expect(
        (await auditMgr.commitAll(workspace, { message: "scoped commit", rootPath: root, paths: ["a.txt"] })).ok,
      ).toBe(true);
      expect((await auditMgr.commitAll(workspace, { message: "empty selection", rootPath: root, paths: [] })).ok).toBe(
        false,
      );

      expect(entries.map((entry) => [entry.operation, entry.category, entry.success])).toEqual([
        ["gitCommit-all", "write", true],
        ["gitCommit-all", "write", false],
      ]);
      expect(entries.every((entry) => entry.connectionId === "system-ws-commit-all-audit")).toBe(true);
      expect(entries.every((entry) => entry.rootPath === root)).toBe(true);
    });

    test("locks and audits merge-into-base against the target worktree", async () => {
      const entries: Record<string, unknown>[] = [];
      const auditMgr = new GitManager({ gitAuditLogStore: { logEntry: (entry) => entries.push(entry) } });
      const root = await initRepo();
      const baseBranch = rg(root, ["branch", "--show-current"]).trim();
      const featurePath = `${root}-feature-audit`;
      tempPaths.push(featurePath);
      rg(root, ["worktree", "add", "-b", "feature-audit", featurePath]);
      await fs.writeFile(path.join(featurePath, "feature.txt"), "feature change\n", "utf8");
      rg(featurePath, ["add", "feature.txt"]);
      rg(featurePath, ["commit", "-q", "-m", "feature change"]);
      const workspace = { id: "ws-merge-base-audit", cwd: featurePath, kind: "terminal" as const };

      expect((await auditMgr.mergeCurrentIntoBase(workspace, { baseBranch, rootPath: featurePath })).ok).toBe(true);
      await fs.writeFile(path.join(root, "dirty-base.txt"), "block the next merge\n", "utf8");
      expect((await auditMgr.mergeCurrentIntoBase(workspace, { baseBranch, rootPath: featurePath })).ok).toBe(false);

      expect(entries.map((entry) => [entry.operation, entry.category, entry.success])).toEqual([
        ["gitMerge-into-base", "write", true],
        ["gitMerge-into-base", "write", false],
      ]);
      expect(entries.every((entry) => entry.connectionId === "system-ws-merge-base-audit")).toBe(true);
      // Git reports the real path; on macOS the temp dir is a symlink (/var → /private/var).
      const realRoot = await fs.realpath(root);
      const entryRoots = await Promise.all(entries.map((entry) => fs.realpath(String(entry.rootPath))));
      expect(entryRoots.every((entryRoot) => entryRoot === realRoot)).toBe(true);
    });

    test("records one success or failure audit row per stash mutation", async () => {
      const entries: Record<string, unknown>[] = [];
      const auditMgr = new GitManager({ gitAuditLogStore: { logEntry: (entry) => entries.push(entry) } });
      const root = await initRepo();
      const workspace = { id: "ws-stash-audit", cwd: root, kind: "terminal" as const };

      await fs.writeFile(path.join(root, "a.txt"), "stash one\n", "utf8");
      expect((await auditMgr.stash(workspace, { message: "one" })).ok).toBe(true);
      expect((await auditMgr.stashApply(workspace, { ref: "stash@{0}" })).ok).toBe(true);
      await fs.writeFile(path.join(root, "a.txt"), "base\n", "utf8");
      expect((await auditMgr.stashDrop(workspace, { ref: "stash@{0}" })).ok).toBe(true);

      await fs.writeFile(path.join(root, "a.txt"), "stash two\n", "utf8");
      expect((await auditMgr.stash(workspace, { message: "two" })).ok).toBe(true);
      expect(
        (
          await auditMgr.stashBranch(workspace, {
            ref: "stash@{0}",
            branchName: "from-stash",
            switchImmediately: false,
          })
        ).ok,
      ).toBe(true);
      expect((await auditMgr.stashPop(workspace, { ref: "stash@{0}" })).ok).toBe(true);
      expect((await auditMgr.stashDrop(workspace, { ref: "stash@{0}" })).ok).toBe(false);

      expect(entries.map((entry) => [entry.operation, entry.category, entry.success])).toEqual([
        ["gitStash", "write", true],
        ["gitStash-apply", "write", true],
        ["gitStash-drop", "write", true],
        ["gitStash", "write", true],
        ["gitStash-branch", "write", true],
        ["gitStash-pop", "write", true],
        ["gitStash-drop", "write", false],
      ]);
      expect(entries.every((entry) => entry.connectionId === "system-ws-stash-audit")).toBe(true);
      expect(entries.every((entry) => entry.rootPath === root)).toBe(true);
    });

    test("stages a fresh verified hunk and refuses a stale token", async () => {
      const root = await initRepo();
      const workspace = { id: "ws-hunk", cwd: root, kind: "terminal" as const };
      await fs.writeFile(path.join(root, "a.txt"), "changed\n", "utf8");
      const preview = await mgr.diffPreview(workspace, { path: "a.txt" });
      const diff = String(preview.diff);
      const header = diff.split(/^(?=@@ )/m)[0] || "";
      const hunk = diff.split(/(?=^@@ )/m).find((part) => part.startsWith("@@ ")) || "";
      const token = String(preview.diffToken);
      await fs.writeFile(path.join(root, "b.txt"), "forged target\n", "utf8");
      const otherPreview = await mgr.diffPreview(workspace, { path: "b.txt" });
      const forgedPatch = `${String(otherPreview.diffHeader || "")}${String(otherPreview.diff || "")}`;
      const forged = await mgr.stageHunk(workspace, { path: "a.txt", diffToken: token, hunk: forgedPatch });
      expect(forged.ok).toBe(false);
      expect(rg(root, ["diff", "--cached", "--name-only"]).trim()).toBe("");
      expect((await mgr.stageHunk(workspace, { path: "a.txt", diffToken: token, hunk: `${header}${hunk}` })).ok).toBe(
        true,
      );
      const stagedPreview = await mgr.diffPreview(workspace, { path: "a.txt", scope: "staged" });
      const stagedDiff = String(stagedPreview.diff);
      const stagedHeader = stagedDiff.split(/^(?=@@ )/m)[0] || "";
      const stagedHunk = stagedDiff.split(/(?=^@@ )/m).find((part) => part.startsWith("@@ ")) || "";
      expect(
        (
          await mgr.stageHunk(workspace, {
            path: "a.txt",
            action: "unstage",
            scope: "staged",
            diffToken: String(stagedPreview.diffToken),
            hunk: `${stagedHeader}${stagedHunk}`,
          })
        ).ok,
      ).toBe(true);
      expect(rg(root, ["diff", "--cached", "--", "a.txt"]).trim()).toBe("");
      await fs.writeFile(path.join(root, "a.txt"), "changed again\n", "utf8");
      const nextPreview = await mgr.diffPreview(workspace, { path: "a.txt" });
      const nextDiff = String(nextPreview.diff);
      const nextHeader = nextDiff.split(/^(?=@@ )/m)[0] || "";
      const nextHunk = nextDiff.split(/(?=^@@ )/m).find((part) => part.startsWith("@@ ")) || "";
      expect(
        (
          await mgr.stageHunk(workspace, {
            path: "a.txt",
            diffToken: String(nextPreview.diffToken),
            hunk: `${nextHeader}${nextHunk}`,
          })
        ).ok,
      ).toBe(true);
      const stale = await mgr.stageHunk(workspace, {
        path: "a.txt",
        diffToken: String(nextPreview.diffToken),
        hunk: `${nextHeader}${nextHunk}`,
      });
      expect(stale.ok).toBe(false);
      expect(stale.summary).toContain("diff changed");
    });

    test("stages a selected later hunk while leaving the other hunk unstaged", async () => {
      const root = await initRepo();
      const workspace = { id: "ws-multi-hunk", cwd: root, kind: "terminal" as const };
      const baseLines = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`);
      await fs.writeFile(path.join(root, "a.txt"), `${baseLines.join("\n")}\n`, "utf8");
      rg(root, ["add", "a.txt"]);
      rg(root, ["commit", "-q", "-m", "long base"]);
      const changedLines = [...baseLines];
      changedLines[1] = "line two changed";
      changedLines[34] = "line thirty-five changed";
      await fs.writeFile(path.join(root, "a.txt"), `${changedLines.join("\n")}\n`, "utf8");

      const preview = await mgr.diffPreview(workspace, { path: "a.txt" });
      const header = String(preview.diff).split(/^(?=@@ )/m)[0] || "";
      const hunks = String(preview.diff)
        .split(/(?=^@@ )/m)
        .filter((part) => part.startsWith("@@ "));
      expect(hunks).toHaveLength(2);
      expect(
        (
          await mgr.stageHunk(workspace, {
            path: "a.txt",
            diffToken: String(preview.diffToken),
            hunk: `${header}${hunks[1]}`,
          })
        ).ok,
      ).toBe(true);
      expect(rg(root, ["diff", "--cached", "--", "a.txt"])).toContain("line thirty-five changed");
      expect(rg(root, ["diff", "--cached", "--", "a.txt"])).not.toContain("line two changed");
      expect(rg(root, ["diff", "--", "a.txt"])).toContain("line two changed");
      expect(rg(root, ["diff", "--", "a.txt"])).not.toContain("line thirty-five changed");
    });

    test("stage and unstage file operations handle a deletion and a renamed path", async () => {
      const root = await initRepo();
      const workspace = { id: "ws-file-kinds", cwd: root, kind: "terminal" as const };
      await fs.rm(path.join(root, "a.txt"));
      expect((await mgr.stageFile(workspace, { path: "a.txt" })).ok).toBe(true);
      expect(rg(root, ["diff", "--cached", "--name-status"])).toContain("D\ta.txt");
      expect((await mgr.unstageFile(workspace, { path: "a.txt" })).ok).toBe(true);
      expect(rg(root, ["diff", "--cached", "--name-status"]).trim()).toBe("");

      await fs.rename(path.join(root, "b.txt"), path.join(root, "renamed.txt"));
      expect((await mgr.stageFile(workspace, { path: "renamed.txt" })).ok).toBe(true);
      expect((await mgr.stageFile(workspace, { path: "b.txt" })).ok).toBe(true);
      expect(rg(root, ["diff", "--cached", "--name-status"])).toMatch(
        /(?:R\d+\tb\.txt\trenamed\.txt|D\tb\.txt|A\trenamed\.txt)/,
      );
      expect((await mgr.unstageFile(workspace, { path: "renamed.txt" })).ok).toBe(true);
      expect((await mgr.unstageFile(workspace, { path: "b.txt" })).ok).toBe(true);
      expect(rg(root, ["diff", "--cached", "--name-status"]).trim()).toBe("");
    });

    test("hunk staging refuses binary content and unresolved conflict paths", async () => {
      const root = await initRepo();
      const workspace = { id: "ws-unsupported-hunks", cwd: root, kind: "terminal" as const };
      await fs.writeFile(path.join(root, "a.txt"), Buffer.from([0, 1, 2, 3, 0, 255]));
      const binaryPreview = await mgr.diffPreview(workspace, { path: "a.txt" });
      const binaryResult = await mgr.stageHunk(workspace, {
        path: "a.txt",
        diffToken: String(binaryPreview.diffToken),
        hunk: String(binaryPreview.diffHeader || "") + "@@ -1 +1 @@\n+binary\n",
      });
      expect(binaryResult.ok).toBe(false);

      const baseBranch = rg(root, ["branch", "--show-current"]).trim();
      rg(root, ["checkout", "-q", "-b", "side"]);
      await fs.writeFile(path.join(root, "b.txt"), "side version\n", "utf8");
      rg(root, ["add", "b.txt"]);
      rg(root, ["commit", "-q", "-m", "side change"]);
      rg(root, ["checkout", "-q", baseBranch]);
      await fs.writeFile(path.join(root, "b.txt"), "main version\n", "utf8");
      rg(root, ["add", "b.txt"]);
      rg(root, ["commit", "-q", "-m", "base change"]);
      expect(() => rg(root, ["merge", "side"])).toThrow();
      const conflictResult = await mgr.stageHunk(workspace, {
        path: "b.txt",
        diffToken: "a".repeat(64),
        hunk: "@@ -1 +1 @@\n+resolved\n",
      });
      expect(conflictResult.ok).toBe(false);
    });
  });
});
