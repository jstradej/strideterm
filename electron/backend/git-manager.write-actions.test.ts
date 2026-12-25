/// <reference types="node" />
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { GitManager } from "./git-manager.js";
import { createGitAuditLogStore } from "./git-audit-log-store.js";
import { reconfigureLogger } from "./logger.js";
import {
  registerGitManagerCleanup,
  createGitFixture,
  createExecMock,
  tempPaths,
} from "../../test/helpers/git-manager-harness.js";

registerGitManagerCleanup();

describe("GitManager", () => {
  // ─── cherry-pick / squash ────────────────────────────────────────

  const cleanSnapshot = {
    available: true,
    branch: "main",
    dirty: false,
    operationState: { kind: "idle", inProgress: false, conflicts: [] },
  };

  test("cherryPick applies commits oldest-first and audits via connection", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const auditLogStore = { logEntry: vi.fn() };
    const manager = new GitManager({ execGitImpl, auditLogStore });
    manager.inspectWorkspace = vi.fn().mockResolvedValue(cleanSnapshot);

    // hashes arrive newest-first (display order)
    const result = await manager.cherryPick(
      { id: "ws-1", cwd: root },
      { hashes: ["bbb222", "aaa111"], connection: { id: "az-1", provider: "azure" } },
    );

    expect(result.ok).toBe(true);
    expect(execGitImpl).toHaveBeenCalledWith(root, ["cherry-pick", "aaa111", "bbb222"]);
    expect(auditLogStore.logEntry).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "gitCherry-pick", success: true }),
    );
  });

  test("_logGitAudit logs a warning but never breaks the git action when the audit DB write throws", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const auditLogStore = {
      logEntry: vi.fn(() => {
        throw new Error("SQLITE_BUSY: database is locked");
      }),
    };
    const manager = new GitManager({ execGitImpl, auditLogStore });
    manager.inspectWorkspace = vi.fn().mockResolvedValue(cleanSnapshot);

    // Reconfigure the shared logger singleton so we get a handle to the
    // underlying winston instance to spy on. getLogger() proxies always
    // resolve the singleton at call time, so this affects git-manager.ts's
    // already-created `log` proxy too.
    const winstonLogger = reconfigureLogger();
    const warnSpy = vi.spyOn(winstonLogger, "warn").mockImplementation(() => winstonLogger);

    try {
      const result = await manager.cherryPick(
        { id: "ws-1", cwd: root },
        { hashes: ["aaa111"], connection: { id: "az-1", provider: "azure" } },
      );

      // The "never break the main flow" contract: the git action itself
      // still succeeds even though the audit write threw.
      expect(result.ok).toBe(true);
      expect(auditLogStore.logEntry).toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith("git audit write failed", expect.objectContaining({ label: "git" }));
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("cherryPick rejects empty and non-hex hashes without touching git", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn();
    const manager = new GitManager({ execGitImpl });

    const empty = await manager.cherryPick({ id: "ws-1", cwd: root }, { hashes: [] });
    expect(empty.ok).toBe(false);
    expect(empty.summary).toContain("No commits");

    const injected = await manager.cherryPick({ id: "ws-1", cwd: root }, { hashes: ["--exec=evil"] });
    expect(injected.ok).toBe(false);
    expect(injected.summary).toContain("Invalid commit hash");
    expect(execGitImpl).not.toHaveBeenCalled();
  });

  test("cherryPick refuses dirty working tree", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn();
    const manager = new GitManager({ execGitImpl });
    manager.inspectWorkspace = vi.fn().mockResolvedValue({ ...cleanSnapshot, dirty: true });

    const result = await manager.cherryPick({ id: "ws-1", cwd: root }, { hashes: ["aaa111"] });

    expect(result.ok).toBe(false);
    expect(result.summary).toContain("Working tree is dirty");
    expect(execGitImpl).not.toHaveBeenCalled();
  });

  test("squashCommits at HEAD soft-resets and commits with the given message", async () => {
    const { root } = await createGitFixture();
    const responses: Record<string, { stdout: string; stderr: string }> = {
      "rev-list aaaa3333^..cccc1111": { stdout: "cccc1111\nbbbb2222\naaaa3333\n", stderr: "" },
      "rev-list --merges aaaa3333^..HEAD": { stdout: "", stderr: "" },
      "merge-base --is-ancestor cccc1111 HEAD": { stdout: "", stderr: "" },
      "rev-parse HEAD": { stdout: "cccc1111\n", stderr: "" },
      "rev-parse --abbrev-ref HEAD": { stdout: "main\n", stderr: "" },
      "reset --soft aaaa3333^": { stdout: "", stderr: "" },
      "commit -m feat: combined": { stdout: "[main ffff6666] feat: combined\n", stderr: "" },
    };
    const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
      const key = args.join(" ");
      if (!(key in responses)) throw { stdout: "", stderr: `Unexpected git call: ${key}` };
      return responses[key];
    });
    const manager = new GitManager({ execGitImpl });
    manager.inspectWorkspace = vi.fn().mockResolvedValue(cleanSnapshot);

    const result = await manager.squashCommits(
      { id: "ws-1", cwd: root },
      { hashes: ["cccc1111", "bbbb2222", "aaaa3333"], message: "feat: combined" },
    );

    expect(result.ok).toBe(true);
    expect(execGitImpl).toHaveBeenCalledWith(root, ["reset", "--soft", "aaaa3333^"]);
    expect(execGitImpl).toHaveBeenCalledWith(root, ["commit", "-m", "feat: combined"]);
    // The at-HEAD path must not rebase or detach.
    const calls = execGitImpl.mock.calls.map(([, args]: [string, string[]]) => args[0]);
    expect(calls).not.toContain("rebase");
    expect(calls).not.toContain("checkout");
  });

  test("squashCommits below HEAD detaches, squashes, and rebases descendants", async () => {
    const { root } = await createGitFixture();
    let revParseHeadCalls = 0;
    const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
      const key = args.join(" ");
      if (key === "rev-parse HEAD") {
        revParseHeadCalls += 1;
        // 1st: resolve current HEAD; 2nd: resolve the squashed commit.
        return { stdout: revParseHeadCalls === 1 ? "eeee5555\n" : "ffff6666\n", stderr: "" };
      }
      const responses: Record<string, { stdout: string; stderr: string }> = {
        "rev-list aaaa3333^..cccc1111": { stdout: "cccc1111\nbbbb2222\naaaa3333\n", stderr: "" },
        "rev-list --merges aaaa3333^..HEAD": { stdout: "", stderr: "" },
        "merge-base --is-ancestor cccc1111 HEAD": { stdout: "", stderr: "" },
        "rev-parse --abbrev-ref HEAD": { stdout: "main\n", stderr: "" },
        "checkout --detach cccc1111": { stdout: "", stderr: "" },
        "reset --soft aaaa3333^": { stdout: "", stderr: "" },
        "commit -m feat: combined": { stdout: "", stderr: "" },
        "rebase --onto ffff6666 cccc1111 main": { stdout: "Successfully rebased\n", stderr: "" },
      };
      if (!(key in responses)) throw { stdout: "", stderr: `Unexpected git call: ${key}` };
      return responses[key];
    });
    const manager = new GitManager({ execGitImpl });
    manager.inspectWorkspace = vi.fn().mockResolvedValue(cleanSnapshot);

    const result = await manager.squashCommits(
      { id: "ws-1", cwd: root },
      { hashes: ["cccc1111", "bbbb2222", "aaaa3333"], message: "feat: combined" },
    );

    expect(result.ok).toBe(true);
    expect(execGitImpl).toHaveBeenCalledWith(root, ["checkout", "--detach", "cccc1111"]);
    expect(execGitImpl).toHaveBeenCalledWith(root, ["rebase", "--onto", "ffff6666", "cccc1111", "main"]);
  });

  test("squashCommits rejects a non-contiguous selection", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
      if (args.join(" ") === "rev-list aaaa3333^..cccc1111") {
        // extra commit in the range that was not selected
        return { stdout: "cccc1111\nbbbb2222\ndddd4444\naaaa3333\n", stderr: "" };
      }
      throw { stdout: "", stderr: "unexpected" };
    });
    const manager = new GitManager({ execGitImpl });

    const result = await manager.squashCommits(
      { id: "ws-1", cwd: root },
      { hashes: ["cccc1111", "bbbb2222", "aaaa3333"], message: "m" },
    );

    expect(result.ok).toBe(false);
    expect(result.summary).toContain("not a contiguous range");
  });

  test("squashCommits rejects when merge commits sit in the rewrite range", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
      const key = args.join(" ");
      if (key === "rev-list aaaa3333^..cccc1111") return { stdout: "cccc1111\nbbbb2222\naaaa3333\n", stderr: "" };
      if (key === "rev-list --merges aaaa3333^..HEAD") return { stdout: "abcd9999\n", stderr: "" };
      throw { stdout: "", stderr: "unexpected" };
    });
    const manager = new GitManager({ execGitImpl });

    const result = await manager.squashCommits(
      { id: "ws-1", cwd: root },
      { hashes: ["cccc1111", "bbbb2222", "aaaa3333"], message: "m" },
    );

    expect(result.ok).toBe(false);
    expect(result.summary).toContain("merge commits");
  });

  test("squashCommits rejects commits that are not on the current branch", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn(async (_cwd: string, args: string[]) => {
      const key = args.join(" ");
      if (key === "rev-list aaaa3333^..cccc1111") return { stdout: "cccc1111\nbbbb2222\naaaa3333\n", stderr: "" };
      if (key === "rev-list --merges aaaa3333^..HEAD") return { stdout: "", stderr: "" };
      if (key === "merge-base --is-ancestor cccc1111 HEAD") throw { stdout: "", stderr: "" };
      throw { stdout: "", stderr: "unexpected" };
    });
    const manager = new GitManager({ execGitImpl });

    const result = await manager.squashCommits(
      { id: "ws-1", cwd: root },
      { hashes: ["cccc1111", "bbbb2222", "aaaa3333"], message: "m" },
    );

    expect(result.ok).toBe(false);
    expect(result.summary).toContain("not on the current branch");
  });

  test("squashCommits requires at least two commits and a message", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn();
    const manager = new GitManager({ execGitImpl });

    const single = await manager.squashCommits({ id: "ws-1", cwd: root }, { hashes: ["aaaa3333"], message: "m" });
    expect(single.ok).toBe(false);
    expect(single.summary).toContain("at least two");

    const noMessage = await manager.squashCommits(
      { id: "ws-1", cwd: root },
      { hashes: ["bbbb2222", "aaaa3333"], message: "  " },
    );
    expect(noMessage.ok).toBe(false);
    expect(noMessage.summary).toContain("message");
    expect(execGitImpl).not.toHaveBeenCalled();
  });

  // ─── execAuthGit login resolution ────────────────────────────────

  const GIT_NEW = async () => "git version 2.43.0.windows.1\n";
  // A connection with no host of its own is a github.com one; the token is scoped to that origin.
  const GITHUB_SCOPE_KEY = "http.https://github.com/.extraheader";

  function decodeAuthHeader(header: string) {
    return Buffer.from(header.split("Basic ")[1], "base64").toString("utf8");
  }

  // The token travels in GIT_CONFIG_* (git >= 2.31), never on the command line.
  function extractAuthCredentials(execMock: ReturnType<typeof vi.fn>) {
    const [, args, options] = execMock.mock.calls[0] as [string, string[], { env?: Record<string, string> }?];
    expect(args.some((a) => a.includes("extraheader"))).toBe(false);
    const env = options?.env;
    if (!env) return null;
    expect(env.GIT_CONFIG_COUNT).toBe("1");
    expect(env.GIT_CONFIG_KEY_0).toBe(GITHUB_SCOPE_KEY);
    return decodeAuthHeader(env.GIT_CONFIG_VALUE_0);
  }

  test("execAuthGit uses connection.login for Azure DevOps connections", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const credentialStore = { getSecret: () => "azure-pat-123" };
    const manager = new GitManager({ execGitImpl, credentialStore, gitVersionImpl: GIT_NEW });

    await manager.execAuthGit(root, ["push"], {
      connection: { login: "azure-user", tokenRef: "secret:azure" },
    });

    expect(extractAuthCredentials(execGitImpl)).toBe("azure-user:azure-pat-123");
  });

  test("execAuthGit falls back to currentUserLogin for GitHub connections", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const credentialStore = { getSecret: () => "ghp_token123" };
    const manager = new GitManager({ execGitImpl, credentialStore, gitVersionImpl: GIT_NEW });

    await manager.execAuthGit(root, ["push", "origin", "refs/tags/v1.0.0"], {
      connection: { currentUserLogin: "jdoe", tokenRef: "secret:gh" },
    });

    expect(extractAuthCredentials(execGitImpl)).toBe("jdoe:ghp_token123");
  });

  test("execAuthGit falls back to x-access-token when no login fields exist", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const credentialStore = { getSecret: () => "some-token" };
    const manager = new GitManager({ execGitImpl, credentialStore, gitVersionImpl: GIT_NEW });

    await manager.execAuthGit(root, ["fetch"], {
      connection: { tokenRef: "secret:ref" },
    });

    expect(extractAuthCredentials(execGitImpl)).toBe("x-access-token:some-token");
  });

  test("execAuthGit for a GitLab connection logs in as oauth2 and scopes the header to the connection's own origin", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const manager = new GitManager({
      execGitImpl,
      credentialStore: { getSecret: () => "glpat-token" },
      gitVersionImpl: GIT_NEW,
    });

    await manager.execAuthGit(root, ["fetch"], {
      // currentUserLogin is the web username; it is not what GitLab git auth is sent.
      connection: {
        provider: "gitlab",
        tokenRef: "cred:gl-1",
        hostUrl: "https://git.corp.example/gitlab",
        currentUserLogin: "jdoe",
      },
    });

    const [, args, options] = execGitImpl.mock.calls[0] as [string, string[], { env?: Record<string, string> }];
    expect(args.some((a) => a.includes("extraheader") || a.includes("glpat"))).toBe(false);
    expect(options.env?.GIT_CONFIG_COUNT).toBe("1");
    expect(options.env?.GIT_CONFIG_KEY_0).toBe("http.https://git.corp.example/.extraheader");
    expect(decodeAuthHeader(options.env!.GIT_CONFIG_VALUE_0)).toBe("oauth2:glpat-token");
  });

  test("execAuthGit for a GitLab connection keeps an explicit login, and sends no token without a valid host", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const manager = new GitManager({
      execGitImpl,
      credentialStore: { getSecret: () => "glpat-token" },
      gitVersionImpl: GIT_NEW,
    });

    await manager.execAuthGit(root, ["fetch"], {
      connection: { provider: "gitlab", tokenRef: "cred:gl-1", hostUrl: "https://gitlab.com", login: "robot" },
    });
    const [, , first] = execGitImpl.mock.calls[0] as [string, string[], { env?: Record<string, string> }];
    expect(decodeAuthHeader(first.env!.GIT_CONFIG_VALUE_0)).toBe("robot:glpat-token");

    execGitImpl.mockClear();
    await manager.execAuthGit(root, ["fetch"], { connection: { provider: "gitlab", tokenRef: "cred:gl-1" } });
    const [, args, options] = execGitImpl.mock.calls[0] as [string, string[], { env?: Record<string, string> }?];
    // No host to scope the token to: plain git, no GitHub default, no token anywhere.
    expect(JSON.stringify([args, options?.env?.GIT_CONFIG_VALUE_0])).not.toContain("glpat-token");
    expect(options?.env?.GIT_CONFIG_KEY_0).toBeUndefined();
  });

  test("execAuthGit on git >= 2.31 keeps the token out of argv and passes it via GIT_CONFIG_* env", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const manager = new GitManager({
      execGitImpl,
      credentialStore: { getSecret: () => "pat-xyz" },
      gitVersionImpl: GIT_NEW,
    });

    await manager.execAuthGit(root, ["fetch", "origin"], { connection: { login: "me", tokenRef: "secret:ref" } });

    const [, args, options] = execGitImpl.mock.calls[0];
    expect(JSON.stringify(args)).not.toMatch(/extraheader|Basic|pat-xyz/);
    expect(args.slice(-2)).toEqual(["fetch", "origin"]);
    expect(options.env.GIT_CONFIG_COUNT).toBe("1");
    expect(options.env.GIT_CONFIG_KEY_0).toBe(GITHUB_SCOPE_KEY);
    expect(options.env.GIT_CONFIG_VALUE_0).toBe(`AUTHORIZATION: Basic ${Buffer.from("me:pat-xyz").toString("base64")}`);
    // The rest of the sanitized git environment is still there.
    expect(options.env.GIT_EDITOR).toBe("true");
  });

  test("execAuthGit on git 2.30 keeps the -c extraheader argv path", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const manager = new GitManager({
      execGitImpl,
      credentialStore: { getSecret: () => "pat-xyz" },
      gitVersionImpl: async () => "git version 2.30.2",
    });

    await manager.execAuthGit(root, ["fetch"], { connection: { login: "me", tokenRef: "secret:ref" } });

    expect(execGitImpl.mock.calls[0]).toHaveLength(2);
    const args = execGitImpl.mock.calls[0][1] as string[];
    const headerArg = args.find((a) => a.startsWith(`${GITHUB_SCOPE_KEY}=`));
    expect(headerArg).toBeDefined();
    expect(decodeAuthHeader(headerArg!)).toBe("me:pat-xyz");
  });

  test("execAuthGit keeps the argv path when git --version is unparseable or fails", async () => {
    const { root } = await createGitFixture();
    for (const gitVersionImpl of [async () => "not a version", async () => Promise.reject(new Error("no git"))]) {
      const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
      const manager = new GitManager({ execGitImpl, credentialStore: { getSecret: () => "t" }, gitVersionImpl });

      await manager.execAuthGit(root, ["fetch"], { connection: { login: "me", tokenRef: "secret:ref" } });

      expect((execGitImpl.mock.calls[0][1] as string[]).some((a) => a.startsWith(`${GITHUB_SCOPE_KEY}=`))).toBe(true);
      expect(execGitImpl.mock.calls[0]).toHaveLength(2);
    }
  });

  test("execAuthGit probes the git version once per manager", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const gitVersionImpl = vi.fn(GIT_NEW);
    const manager = new GitManager({ execGitImpl, credentialStore: { getSecret: () => "t" }, gitVersionImpl });

    await manager.execAuthGit(root, ["fetch"], { connection: { login: "me", tokenRef: "secret:ref" } });
    await manager.execAuthGit(root, ["pull"], { connection: { login: "me", tokenRef: "secret:ref" } });

    expect(gitVersionImpl).toHaveBeenCalledTimes(1);
  });

  test("execAuthGit appends to an existing GIT_CONFIG_COUNT instead of overwriting it", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const manager = new GitManager({
      execGitImpl,
      credentialStore: { getSecret: () => "pat-xyz" },
      gitVersionImpl: GIT_NEW,
    });
    const names = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"] as const;
    const previous = names.map((name) => process.env[name]);
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "core.autocrlf";
    process.env.GIT_CONFIG_VALUE_0 = "false";
    try {
      await manager.execAuthGit(root, ["fetch"], { connection: { login: "me", tokenRef: "secret:ref" } });
    } finally {
      names.forEach((name, i) => {
        if (previous[i] === undefined) delete process.env[name];
        else process.env[name] = previous[i];
      });
    }

    const env = execGitImpl.mock.calls[0][2].env;
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect(env.GIT_CONFIG_KEY_0).toBe("core.autocrlf");
    expect(env.GIT_CONFIG_VALUE_0).toBe("false");
    expect(env.GIT_CONFIG_KEY_1).toBe(GITHUB_SCOPE_KEY);
    expect(decodeAuthHeader(env.GIT_CONFIG_VALUE_1)).toBe("me:pat-xyz");
  });

  test("execAuthGit sends an Azure token only to the organization's own hosts, never unscoped", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const manager = new GitManager({
      execGitImpl,
      credentialStore: { getSecret: () => "pat-xyz" },
      gitVersionImpl: GIT_NEW,
    });

    await manager.execAuthGit(root, ["fetch", "--all"], {
      connection: { login: "me", tokenRef: "secret:ref", orgUrl: "https://dev.azure.com/Acme" },
    });

    const env = execGitImpl.mock.calls[0][2].env;
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect([env.GIT_CONFIG_KEY_0, env.GIT_CONFIG_KEY_1]).toEqual([
      "http.https://dev.azure.com/.extraheader",
      "http.https://acme.visualstudio.com/.extraheader",
    ]);
  });

  test("execAuthGitStreaming passes the token through env on git >= 2.31", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "pushed\n", stderr: "" });
    const manager = new GitManager({
      execGitImpl,
      credentialStore: { getSecret: () => "pat-xyz" },
      gitVersionImpl: GIT_NEW,
    });
    const onData = vi.fn();

    await manager.execAuthGitStreaming(root, ["push"], { connection: { login: "me", tokenRef: "secret:ref" }, onData });

    expect(extractAuthCredentials(execGitImpl)).toBe("me:pat-xyz");
    expect(onData).toHaveBeenCalledWith("pushed\n");
  });

  test("execAuthGit skips auth when no credentialStore", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const manager = new GitManager({ execGitImpl });

    await manager.execAuthGit(root, ["push"], {
      connection: { login: "user", tokenRef: "secret:ref" },
    });

    expect(execGitImpl).toHaveBeenCalledWith(root, ["push"]);
  });

  // ─── Phase 4: forcePushWithLease audit log ────────────────────────

  test("forcePushWithLease records expectedRef, previousRemoteRef, newRemoteRef in gitAuditLogStore", async () => {
    const { root } = await createGitFixture();
    // execGitImpl call sequence:
    // 1. inspectWorkspace (several calls — mocked below)
    // 2. rev-parse origin/feature-x → expectedRef hash
    // 3. push --force-with-lease=feature-x:abc123 origin feature-x → success
    // 4. rev-parse HEAD → newRemoteRef hash
    const execGitImpl = createExecMock({
      [`${root}::rev-parse --show-toplevel`]: { stdout: `${root}\n`, stderr: "" },
      [`${root}::rev-parse --abbrev-ref HEAD`]: { stdout: "feature-x\n", stderr: "" },
      [`${root}::remote -v`]: {
        stdout: "origin\thttps://example.com/repo.git (fetch)\norigin\thttps://example.com/repo.git (push)\n",
        stderr: "",
      },
      [`${root}::rev-list --count HEAD`]: { stdout: "5\n", stderr: "" },
      [`${root}::status --porcelain=v2 --branch --untracked-files=all`]: {
        stdout: "# branch.head feature-x\n# branch.upstream origin/feature-x\n# branch.ab +2 -3\n",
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
        stdout: "feature-x\norigin/feature-x\n",
        stderr: "",
      },
      [`${root}::rev-list --left-right --count HEAD...origin/feature-x`]: { stdout: "2\t3\n", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18 origin/feature-x..HEAD`]: {
        stdout: "",
        stderr: "",
      },
      [`${root}::diff --name-status origin/feature-x...HEAD`]: { stdout: "", stderr: "" },
      [`${root}::diff --shortstat origin/feature-x...HEAD`]: { stdout: "", stderr: "" },
      [`${root}::diff --cached --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --name-only --diff-filter=U`]: { stdout: "", stderr: "" },
      // Pre-push: resolve upstream hash
      [`${root}::rev-parse origin/feature-x`]: { stdout: "abc123abc123\n", stderr: "" },
      // The actual push (with explicit lease ref)
      [`${root}::push --force-with-lease=feature-x:abc123abc123 origin feature-x`]: {
        stdout: "",
        stderr: "To https://example.com/repo.git\n + abc123..def456 feature-x -> feature-x (forced)\n",
      },
      // Post-push: resolve HEAD
      [`${root}::rev-parse HEAD`]: { stdout: "def456def456\n", stderr: "" },
    });
    const gitAuditLogStore = { logEntry: vi.fn() };
    const manager = new GitManager({ execGitImpl, gitAuditLogStore });
    manager.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });

    const result = await manager.forcePushWithLease({ id: "ws-1", cwd: root }, { connection: null });

    expect(result.ok).toBe(true);
    expect(gitAuditLogStore.logEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "system-ws-1",
        category: "write",
        expectedRef: "abc123abc123",
        previousRemoteRef: "abc123abc123",
        newRemoteRef: "def456def456",
      }),
    );
  });

  test("push with connection=null writes to gitAuditLogStore, not auditLogStore", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const auditLogStore = { logEntry: vi.fn() };
    const gitAuditLogStore = { logEntry: vi.fn() };
    const manager = new GitManager({ execGitImpl, auditLogStore, gitAuditLogStore });
    manager.inspectWorkspace = vi.fn().mockResolvedValue({
      available: true,
      branch: "main",
      upstream: "origin/main",
      aheadCount: 1,
      behindCount: 0,
      dirty: false,
      remotes: { origin: "https://example.com/repo.git" },
      operationState: { kind: "idle", inProgress: false, conflicts: [] },
    });

    const result = await manager.push({ id: "ws-2", cwd: root }, { connection: null });

    expect(result.ok).toBe(true);
    expect(auditLogStore.logEntry).not.toHaveBeenCalled();
    expect(gitAuditLogStore.logEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "system-ws-2",
        remoteUrl: "https://example.com/repo.git",
        category: "write",
      }),
    );
  });

  test("system Git audit records redact credentials from remote URL, resource id, and error", async () => {
    const auditDir = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-git-audit-"));
    tempPaths.push(auditDir);
    const store = createGitAuditLogStore(path.join(auditDir, "git-audit.db"));
    const manager = new GitManager({ gitAuditLogStore: store });
    const cases = [
      {
        type: "push",
        remoteUrl: "https://user:pa(ss),word!$&'()*+;=@host.example/repo.git",
        expected: "https://[REDACTED]@host.example/repo.git",
        secret: "pa(ss),word!$&'()*+;=",
      },
      {
        type: "fetch",
        remoteUrl: "https://review-test-username@host.example/repo.git",
        expected: "https://[REDACTED]@host.example/repo.git",
        secret: "review-test-username",
      },
      {
        type: "pull",
        remoteUrl: "https://host.example/repo.git?access_token=review-test-query-token",
        expected: "https://host.example/repo.git?access_token=[REDACTED]",
        secret: "review-test-query-token",
      },
      {
        type: "push-tag",
        remoteUrl: "git@github.com:owner/repo.git",
        expected: "git@github.com:owner/repo.git",
        secret: "review-test-absent",
      },
    ];

    try {
      cases.forEach(({ type, remoteUrl, secret, expected }, index) => {
        manager._logGitAudit({
          type,
          connection: null,
          success: false,
          workspaceId: `workspace-audit-redaction-${index}`,
          remoteUrl,
          errorMessage: `push failed for ${remoteUrl}`,
        });
        const { entries } = store.query();
        const entry = entries.find((candidate) => candidate.resourceId === `${type}@${expected}`);
        expect(entry).toBeDefined();
        expect(entry).toMatchObject({ remoteUrl: expected });
        expect(entry?.errorMessage).not.toContain(secret);
      });
    } finally {
      store.close();
    }
  });

  test("fetch with connection=null writes to gitAuditLogStore", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const gitAuditLogStore = { logEntry: vi.fn() };
    const manager = new GitManager({ execGitImpl, gitAuditLogStore });
    manager.inspectWorkspace = vi.fn().mockResolvedValue({
      available: true,
      branch: "main",
      upstream: "origin/main",
      aheadCount: 0,
      behindCount: 0,
      dirty: false,
      remotes: { origin: "https://example.com/repo.git" },
      operationState: { kind: "idle", inProgress: false, conflicts: [] },
    });

    const result = await manager.fetch({ id: "ws-3", cwd: root }, { connection: null });

    expect(result.ok).toBe(true);
    expect(gitAuditLogStore.logEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "system-ws-3",
        category: "read",
      }),
    );
  });

  // ─── P-1: dirtyCount consistency ─────────────────────────────────

  test("dirtyCount equals unique changed-file count for staged+unstaged only", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = createExecMock({
      [`${root}::rev-parse --show-toplevel`]: { stdout: `${root}\n`, stderr: "" },
      [`${root}::rev-parse --abbrev-ref HEAD`]: { stdout: "main\n", stderr: "" },
      [`${root}::remote -v`]: { stdout: "", stderr: "" },
      [`${root}::rev-list --count HEAD`]: { stdout: "5\n", stderr: "" },
      [`${root}::status --porcelain=v2 --branch --untracked-files=all`]: {
        stdout: [
          "# branch.head main",
          "1 M. N... 100644 100644 100644 aaa bbb src/a.js",
          "1 .M N... 100644 100644 100644 ccc ddd src/b.js",
        ].join("\n"),
        stderr: "",
      },
      [`${root}::status --short`]: { stdout: "M  src/a.js\n M src/b.js\n", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18`]: { stdout: "", stderr: "" },
      [`${root}::rev-parse --git-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::rev-parse --git-common-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::worktree list --porcelain`]: {
        stdout: `worktree ${root}\nHEAD abc\nbranch refs/heads/main\n`,
        stderr: "",
      },
      [`${root}::for-each-ref --format=%(refname:short) refs/heads refs/remotes`]: { stdout: "main\n", stderr: "" },
      [`${root}::diff --cached --shortstat`]: { stdout: " 1 file changed, 2 insertions(+)\n", stderr: "" },
      [`${root}::diff --shortstat`]: { stdout: " 1 file changed, 1 deletion(-)\n", stderr: "" },
      [`${root}::diff --name-only --diff-filter=U`]: { stdout: "", stderr: "" },
    });
    const manager = new GitManager({ execGitImpl });
    manager.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });

    const snapshot = await manager.inspectWorkspace({ id: "ws-1", cwd: root, kind: "terminal" });

    expect(snapshot.staged as unknown[]).toHaveLength(1);
    expect(snapshot.unstaged as unknown[]).toHaveLength(1);
    expect(snapshot.untracked as unknown[]).toHaveLength(0);
    expect(snapshot.dirtyCount).toBe(2);
    expect(snapshot.dirty).toBe(true);
  });

  test("dirtyCount equals unique changed-file count for untracked only", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = createExecMock({
      [`${root}::rev-parse --show-toplevel`]: { stdout: `${root}\n`, stderr: "" },
      [`${root}::rev-parse --abbrev-ref HEAD`]: { stdout: "main\n", stderr: "" },
      [`${root}::remote -v`]: { stdout: "", stderr: "" },
      [`${root}::rev-list --count HEAD`]: { stdout: "5\n", stderr: "" },
      [`${root}::status --porcelain=v2 --branch --untracked-files=all`]: {
        stdout: ["# branch.head main", "? new-file.txt", "? another.txt"].join("\n"),
        stderr: "",
      },
      [`${root}::status --short`]: { stdout: "?? new-file.txt\n?? another.txt\n", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18`]: { stdout: "", stderr: "" },
      [`${root}::rev-parse --git-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::rev-parse --git-common-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::worktree list --porcelain`]: {
        stdout: `worktree ${root}\nHEAD abc\nbranch refs/heads/main\n`,
        stderr: "",
      },
      [`${root}::for-each-ref --format=%(refname:short) refs/heads refs/remotes`]: { stdout: "main\n", stderr: "" },
      [`${root}::diff --cached --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --shortstat`]: { stdout: "", stderr: "" },
      [`${root}::diff --name-only --diff-filter=U`]: { stdout: "", stderr: "" },
    });
    const manager = new GitManager({ execGitImpl });
    manager.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });

    const snapshot = await manager.inspectWorkspace({ id: "ws-1", cwd: root, kind: "terminal" });

    expect(snapshot.staged as unknown[]).toHaveLength(0);
    expect(snapshot.unstaged as unknown[]).toHaveLength(0);
    expect(snapshot.untracked as unknown[]).toHaveLength(2);
    expect(snapshot.dirtyCount).toBe(2);
    expect(snapshot.dirty).toBe(true);
  });

  test("dirtyCount deduplicates same path across staged+unstaged+untracked (mix of 3 unique files)", async () => {
    const { root } = await createGitFixture();
    const execGitImpl = createExecMock({
      [`${root}::rev-parse --show-toplevel`]: { stdout: `${root}\n`, stderr: "" },
      [`${root}::rev-parse --abbrev-ref HEAD`]: { stdout: "main\n", stderr: "" },
      [`${root}::remote -v`]: { stdout: "", stderr: "" },
      [`${root}::rev-list --count HEAD`]: { stdout: "5\n", stderr: "" },
      [`${root}::status --porcelain=v2 --branch --untracked-files=all`]: {
        stdout: [
          "# branch.head main",
          "1 MM N... 100644 100644 100644 aaa bbb src/a.js",
          "1 .M N... 100644 100644 100644 ccc ddd src/b.js",
          "? new.txt",
        ].join("\n"),
        stderr: "",
      },
      [`${root}::status --short`]: { stdout: "MM src/a.js\n M src/b.js\n?? new.txt\n", stderr: "" },
      [`${root}::log --date=relative --pretty=format:%h%x09%ad%x09%an%x09%d%x09%s -n 18`]: { stdout: "", stderr: "" },
      [`${root}::rev-parse --git-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::rev-parse --git-common-dir`]: { stdout: ".git\n", stderr: "" },
      [`${root}::worktree list --porcelain`]: {
        stdout: `worktree ${root}\nHEAD abc\nbranch refs/heads/main\n`,
        stderr: "",
      },
      [`${root}::for-each-ref --format=%(refname:short) refs/heads refs/remotes`]: { stdout: "main\n", stderr: "" },
      [`${root}::diff --cached --shortstat`]: { stdout: " 1 file changed, 3 insertions(+)\n", stderr: "" },
      [`${root}::diff --shortstat`]: { stdout: " 2 files changed, 1 insertion(+)\n", stderr: "" },
      [`${root}::diff --name-only --diff-filter=U`]: { stdout: "", stderr: "" },
    });
    const manager = new GitManager({ execGitImpl });
    manager.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });

    const snapshot = await manager.inspectWorkspace({ id: "ws-1", cwd: root, kind: "terminal" });

    // src/a.js appears in both staged and unstaged — must count once
    expect((snapshot.staged as Array<{ path: string }>).map((e) => e.path)).toContain("src/a.js");
    expect((snapshot.unstaged as Array<{ path: string }>).map((e) => e.path)).toContain("src/a.js");
    expect((snapshot.unstaged as Array<{ path: string }>).map((e) => e.path)).toContain("src/b.js");
    expect((snapshot.untracked as Array<{ path: string }>).map((e) => e.path)).toContain("new.txt");
    expect(snapshot.dirtyCount).toBe(3);
    expect(snapshot.dirty).toBe(true);
  });

  // ─── runWriteAction rootPath routing ─────────────────────────────

  describe("runWriteAction rootPath routing", () => {
    test("runWriteAction uses rootPath as effectiveCwd when provided", async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-rw-"));
      tempPaths.push(root);
      await fs.mkdir(path.join(root, ".git"), { recursive: true });
      await fs.mkdir(path.join(root, "sub"), { recursive: true });
      await fs.mkdir(path.join(root, "sub", ".git"), { recursive: true });

      const subPath = path.join(root, "sub").replace(/\\/g, "/");

      const execGitImpl = async (cwd: string, args: string[]) => {
        if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return { stdout: cwd + "\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "main\n", stderr: "" };
        if (args[0] === "remote") return { stdout: "", stderr: "" };
        if (args[0] === "rev-list" && args[1] === "--count") return { stdout: "1\n", stderr: "" };
        if (args[0] === "status" && args.includes("--porcelain=v2"))
          return { stdout: "# branch.oid abc\n# branch.head main\n", stderr: "" };
        if (args[0] === "status" && args.includes("--short")) return { stdout: "", stderr: "" };
        if (args[0] === "log") return { stdout: "", stderr: "" };
        if (args[0] === "stash" && args[1] === "list") return { stdout: "", stderr: "" };
        if (args[0] === "diff" && args.includes("--cached")) return { stdout: "", stderr: "" };
        if (args[0] === "diff" && args.includes("--shortstat")) return { stdout: "", stderr: "" };
        if (args[0] === "diff" && args.includes("--name-only")) return { stdout: "", stderr: "" };
        if (args[0] === "diff") return { stdout: "", stderr: "" };
        if (args[0] === "ls-files") return { stdout: "", stderr: "" };
        if (args[0] === "worktree")
          return { stdout: `worktree ${cwd}\nHEAD abc\nbranch refs/heads/main\n`, stderr: "" };
        if (args[0] === "for-each-ref") return { stdout: "main\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1] === "--git-dir") return { stdout: ".git\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1] === "--git-common-dir") return { stdout: ".git\n", stderr: "" };
        return { stdout: "", stderr: "" };
      };

      const mgr = new GitManager({ execGitImpl });
      mgr.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });

      const workspace = { id: "ws1", cwd: root.replace(/\\/g, "/"), gitRoots: [root.replace(/\\/g, "/"), subPath] };

      let actionCwd: string | null = null;
      await mgr.runWriteAction(workspace, {
        type: "fetch",
        label: "Fetch",
        rootPath: subPath,
        skipPreflight: true,
        run: async (cwd) => {
          actionCwd = cwd;
          return { stdout: "", stderr: "" };
        },
      });

      expect(path.resolve(actionCwd || "")).toBe(path.resolve(subPath));
    });

    test("runWriteAction uses workspace.cwd when rootPath is not provided", async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-rw2-"));
      tempPaths.push(root);
      await fs.mkdir(path.join(root, ".git"), { recursive: true });

      const normalizedRoot = root.replace(/\\/g, "/");

      const execGitImpl = async (cwd: string, args: string[]) => {
        if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return { stdout: cwd + "\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "main\n", stderr: "" };
        if (args[0] === "remote") return { stdout: "", stderr: "" };
        if (args[0] === "rev-list" && args[1] === "--count") return { stdout: "1\n", stderr: "" };
        if (args[0] === "status" && args.includes("--porcelain=v2"))
          return { stdout: "# branch.oid abc\n# branch.head main\n", stderr: "" };
        if (args[0] === "status" && args.includes("--short")) return { stdout: "", stderr: "" };
        if (args[0] === "log") return { stdout: "", stderr: "" };
        if (args[0] === "diff") return { stdout: "", stderr: "" };
        if (args[0] === "worktree")
          return { stdout: `worktree ${cwd}\nHEAD abc\nbranch refs/heads/main\n`, stderr: "" };
        if (args[0] === "for-each-ref") return { stdout: "main\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1] === "--git-dir") return { stdout: ".git\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1] === "--git-common-dir") return { stdout: ".git\n", stderr: "" };
        return { stdout: "", stderr: "" };
      };

      const mgr = new GitManager({ execGitImpl });
      mgr.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });

      const workspace = { id: "ws2", cwd: normalizedRoot };

      let actionCwd: string | null = null;
      await mgr.runWriteAction(workspace, {
        type: "fetch",
        label: "Fetch",
        // rootPath omitted
        skipPreflight: true,
        run: async (cwd) => {
          actionCwd = cwd;
          return { stdout: "", stderr: "" };
        },
      });

      expect(path.resolve(actionCwd || "")).toBe(path.resolve(normalizedRoot));
    });

    test("runWriteAction includes rootPath in audit log extra", async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-audit-"));
      tempPaths.push(root);
      await fs.mkdir(path.join(root, ".git"), { recursive: true });
      const subPath = path.join(root, "sub").replace(/\\/g, "/");
      await fs.mkdir(path.join(root, "sub"), { recursive: true });
      await fs.mkdir(path.join(root, "sub", ".git"), { recursive: true });

      const execGitImpl = async (cwd: string, args: string[]) => {
        if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return { stdout: cwd + "\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "main\n", stderr: "" };
        if (args[0] === "remote") return { stdout: "", stderr: "" };
        if (args[0] === "rev-list" && args[1] === "--count") return { stdout: "1\n", stderr: "" };
        if (args[0] === "status" && args.includes("--porcelain=v2"))
          return { stdout: "# branch.oid abc\n# branch.head main\n", stderr: "" };
        if (args[0] === "status" && args.includes("--short")) return { stdout: "", stderr: "" };
        if (args[0] === "log") return { stdout: "", stderr: "" };
        if (args[0] === "diff") return { stdout: "", stderr: "" };
        if (args[0] === "worktree")
          return { stdout: `worktree ${cwd}\nHEAD abc\nbranch refs/heads/main\n`, stderr: "" };
        if (args[0] === "for-each-ref") return { stdout: "main\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1] === "--git-dir") return { stdout: ".git\n", stderr: "" };
        if (args[0] === "rev-parse" && args[1] === "--git-common-dir") return { stdout: ".git\n", stderr: "" };
        return { stdout: "", stderr: "" };
      };

      const mgr = new GitManager({ execGitImpl });
      mgr.detectLazygit = async () => ({ available: false, backend: null, error: "missing", launch: null });

      const auditEntries: Array<Record<string, unknown>> = [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mgr._logGitAudit = (entry: any) => auditEntries.push(entry);

      const workspace = {
        id: "ws-audit",
        cwd: root.replace(/\\/g, "/"),
        gitRoots: [root.replace(/\\/g, "/"), subPath],
      };

      await mgr.runWriteAction(workspace, {
        type: "fetch",
        label: "Fetch",
        rootPath: subPath,
        skipPreflight: true,
        run: async () => ({ stdout: "", stderr: "" }),
      });

      const successEntry = auditEntries.find((e) => e.success === true);
      expect(successEntry).toBeTruthy();
      expect(path.resolve(String((successEntry!.extra as Record<string, unknown>)?.rootPath || ""))).toBe(
        path.resolve(subPath),
      );
    });

    test.each([
      { outcome: "success", shouldReject: false },
      { outcome: "failure", shouldReject: true },
    ])("runWriteAction emits exactly one audit outcome for a $outcome mutation", async ({ shouldReject }) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-audit-count-"));
      tempPaths.push(root);
      const gitAuditLogStore = { logEntry: vi.fn() };
      const mgr = new GitManager({
        gitAuditLogStore,
        execGitImpl: vi.fn(async () => ({ stdout: "", stderr: "" })),
      });
      const operationState = { kind: "", inProgress: false, conflicts: [] };
      const snapshot = {
        available: true,
        rootPath: root,
        operationState,
        remotes: {},
        dirty: false,
      };
      mgr._inspectRoot = vi.fn().mockResolvedValue(snapshot);
      const actionError = new Error("rejected by git");

      const result = await mgr.runWriteAction(
        { id: "ws-audit-count", cwd: root },
        {
          type: "create-branch",
          label: "Create branch",
          rootPath: root,
          skipPreflight: true,
          run: async () => {
            if (shouldReject) throw actionError;
            return { stdout: "created", stderr: "" };
          },
        },
      );

      expect(result.ok).toBe(!shouldReject);
      expect(gitAuditLogStore.logEntry).toHaveBeenCalledTimes(1);
      expect(gitAuditLogStore.logEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: "gitCreate-branch",
          category: "write",
          success: !shouldReject,
          durationMs: expect.any(Number),
          rootPath: root,
        }),
      );
    });
  });

  // ─── inspectWorkspaceRoots ────────────────────────────────────────

  describe("inspectWorkspaceRoots", () => {
    test("returns empty result when workspace has no cwd and no gitRoots", async () => {
      const mgr = new GitManager({});
      const result = await mgr.inspectWorkspaceRoots({ id: "ws1", cwd: "", gitRoots: [] });
      expect(result.roots).toEqual([]);
      expect(result.primaryRoot).toBe("");
    });

    test("uses workspace.cwd as single root when gitRoots is empty", async () => {
      const mgr = new GitManager({});
      const fakeSnap = { workspaceId: "ws1", rootPath: "/repo", branch: "main", available: true };
      mgr._inspectRoot = vi.fn().mockResolvedValue(fakeSnap);
      const result = await mgr.inspectWorkspaceRoots({ id: "ws1", cwd: "/repo", gitRoots: [] });
      expect(result.roots).toHaveLength(1);
      expect(result.primaryRoot).toBe("/repo");
      expect(mgr._inspectRoot).toHaveBeenCalledWith(expect.objectContaining({ id: "ws1" }), "/repo");
    });

    test("returns N snapshots for N gitRoots entries", async () => {
      const mgr = new GitManager({});
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mgr._inspectRoot = vi.fn().mockImplementation(async (ws: any, rp: string) => ({
        workspaceId: ws.id,
        rootPath: rp,
        available: true,
      }));
      const workspace = { id: "ws1", cwd: "/ms", gitRoots: ["/ms/api", "/ms/web", "/ms/infra"] };
      const result = await mgr.inspectWorkspaceRoots(workspace);
      expect(result.roots).toHaveLength(3);
      expect(result.primaryRoot).toBe("/ms/api");
      expect(mgr._inspectRoot).toHaveBeenCalledTimes(3);
    });

    test("refreshWorkspaces cache key isolates siblings", async () => {
      const mgr = new GitManager({
        execGitImpl: vi.fn(async (cwd: string, args: string[]) => ({
          stdout: args[0] === "rev-parse" && args[1] === "--show-toplevel" ? cwd : ".git",
          stderr: "",
        })),
      });
      let inspectCount = 0;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mgr._inspectRoot = vi.fn().mockImplementation(async (ws: any, rp: string) => {
        inspectCount++;
        return { workspaceId: ws.id, rootPath: rp, available: true };
      });
      const workspace = { id: "ws1", cwd: "/ms", gitRoots: ["/ms/api", "/ms/web"] };

      // First refresh — both roots are inspected
      await mgr.refreshWorkspaces([workspace]);
      expect(inspectCount).toBe(2);

      // Second refresh within TTL — both are cached
      await mgr.refreshWorkspaces([workspace]);
      expect(inspectCount).toBe(2);

      // Invalidate only /ms/api cache, /ms/web remains
      mgr.invalidateSnapshotCache("ws1", "/ms/api");

      // Third refresh — only api gets re-inspected
      await mgr.refreshWorkspaces([workspace]);
      expect(inspectCount).toBe(3);
    });

    test("inspectWorkspace back-compat returns primary root snapshot", async () => {
      const mgr = new GitManager({});
      const fakeSnap = { workspaceId: "ws1", rootPath: "/repo", branch: "main", available: true };
      mgr._inspectRoot = vi.fn().mockResolvedValue(fakeSnap);
      const result = await mgr.inspectWorkspace({ id: "ws1", cwd: "/repo", kind: "terminal" });
      expect(result).toBe(fakeSnap);
    });

    test("getSnapshot returns primary root snapshot when called without rootPath", () => {
      const mgr = new GitManager({});
      const primary = { workspaceId: "ws1", rootPath: "/ms/api", branch: "main", available: true };
      const secondary = { workspaceId: "ws1", rootPath: "/ms/web", branch: "main", available: true };
      mgr.snapshots.set(mgr._cacheKey("ws1", "/ms/api"), primary);
      mgr.snapshots.set(mgr._cacheKey("ws1", "/ms/web"), secondary);
      expect(mgr.getSnapshot("ws1")).toBe(primary);
    });

    test("getSnapshot returns the requested root snapshot when rootPath is provided", () => {
      const mgr = new GitManager({});
      const primary = { workspaceId: "ws1", rootPath: "/ms/api", branch: "main", available: true };
      const secondary = { workspaceId: "ws1", rootPath: "/ms/web", branch: "main", available: true };
      mgr.snapshots.set(mgr._cacheKey("ws1", "/ms/api"), primary);
      mgr.snapshots.set(mgr._cacheKey("ws1", "/ms/web"), secondary);
      expect(mgr.getSnapshot("ws1", "/ms/web")).toBe(secondary);
    });
  });

  // ─── stash rootPath routing ───────────────────────────────────────

  describe("stash rootPath routing", () => {
    test("stash uses rootPath as effective cwd when provided", async () => {
      const calls: Array<{ cwd: string; cmd: string }> = [];
      const execGitImpl = vi.fn().mockImplementation(async (cwd: string, args: string[]) => {
        calls.push({ cwd, cmd: args[0] });
        return { stdout: "No local changes to save\n", stderr: "" };
      });
      const mgr = new GitManager({ execGitImpl });
      const workspace = { id: "ws1", cwd: "/ms" };
      await mgr.stash(workspace, { rootPath: "/ms/api" });
      expect(calls[0].cwd).toBe("/ms/api");
    });

    test("stash falls back to workspace.cwd when rootPath is empty", async () => {
      const calls: string[] = [];
      const execGitImpl = vi.fn().mockImplementation(async (cwd: string) => {
        calls.push(cwd);
        return { stdout: "No local changes to save\n", stderr: "" };
      });
      const mgr = new GitManager({ execGitImpl });
      await mgr.stash({ id: "ws1", cwd: "/ms/root" }, { rootPath: "" });
      expect(calls[0]).toBe("/ms/root");
    });

    test("stashPop uses rootPath as effective cwd when provided", async () => {
      const calls: string[] = [];
      const execGitImpl = vi.fn().mockImplementation(async (cwd: string) => {
        calls.push(cwd);
        return { stdout: "HEAD is now at abc main\n", stderr: "" };
      });
      const mgr = new GitManager({ execGitImpl });
      await mgr.stashPop({ id: "ws1", cwd: "/ms" }, { rootPath: "/ms/web" });
      expect(calls[0]).toBe("/ms/web");
    });
  });
});
