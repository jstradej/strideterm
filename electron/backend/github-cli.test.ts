import { chmod, mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  GH_STATUS_CACHE_MS,
  createGhRunner,
  createGhStatusProbe,
  ghChildEnv,
  ghUploadTimeoutMs,
  redactGhOutput,
  resolveGhExecutable,
  sanitizeAttachmentAlt,
  uploadAttachmentsWithGh,
  type GhRunResult,
  type GhRunner,
} from "./github-cli.js";

const ok = (stdout = ""): GhRunResult => ({ stdout, stderr: "", exitCode: 0, killed: false });
const failed = (stderr: string, exitCode = 1): GhRunResult => ({ stdout: "", stderr, exitCode, killed: false });
const VERSION = "gh version 2.103.3 (2026-10-26)\nhttps://github.com/cli/cli/releases/tag/v2.103.3\n";

/** A scripted `gh`: the answer is picked by the first arguments. */
function scripted(answers: {
  version?: GhRunResult;
  user?: GhRunResult;
  auth?: GhRunResult;
  edit?: GhRunResult | GhRunResult[];
}) {
  const calls: Array<{ args: string[]; cwd?: string; timeoutMs: number }> = [];
  const edits = Array.isArray(answers.edit) ? [...answers.edit] : undefined;
  const run: GhRunner = async (args, options) => {
    calls.push({ args, ...options });
    if (args[0] === "--version") return answers.version ?? ok(VERSION);
    if (args[0] === "api") return answers.user ?? ok("jstradej\n");
    if (args[0] === "auth") return answers.auth ?? ok("");
    if (args[0] === "issue") return (edits ? edits.shift() : (answers.edit as GhRunResult)) ?? ok("");
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return { run, calls };
}

describe("child environment", () => {
  test("drops every token and override, keeps the rest, and sets the quiet switches", () => {
    const env = ghChildEnv({
      PATH: "/usr/bin",
      HOME: "/home/u",
      GH_TOKEN: "t1",
      GITHUB_TOKEN: "t2",
      GH_ENTERPRISE_TOKEN: "t3",
      GITHUB_ENTERPRISE_TOKEN: "t4",
      GH_HOST: "evil.example",
      GH_DEBUG: "api",
      GH_REPO: "a/b",
      GH_FORCE_TTY: "1",
      CLICOLOR_FORCE: "1",
    });
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      HOME: "/home/u",
      GH_TELEMETRY: "false",
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
      NO_COLOR: "1",
    });
    for (const key of [
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "GH_ENTERPRISE_TOKEN",
      "GITHUB_ENTERPRISE_TOKEN",
      "GH_HOST",
      "GH_DEBUG",
      "GH_REPO",
      "GH_FORCE_TTY",
      "CLICOLOR_FORCE",
    ])
      expect(env).not.toHaveProperty(key);
  });

  test("Windows environment names are case-insensitive", () => {
    const env = ghChildEnv({ Path: "C:\\x", gh_token: "t", Github_Token: "t" }, "win32");
    expect(Object.keys(env).map((key) => key.toLowerCase())).not.toContain("gh_token");
    expect(Object.keys(env).map((key) => key.toLowerCase())).not.toContain("github_token");
    expect(env.Path).toBe("C:\\x");
  });
});

describe("executable resolution with a mocked platform", () => {
  const find = (platform: string, env: NodeJS.ProcessEnv, present: string[]) =>
    resolveGhExecutable({
      platform,
      env,
      homedir: () => (platform === "win32" ? "C:\\Users\\u" : "/home/u"),
      isExecutable: async (file) => present.includes(file),
    });

  test("macOS finds Homebrew even when the GUI app's PATH lacks it", async () => {
    expect(await find("darwin", { PATH: "/usr/bin:/bin" }, ["/opt/homebrew/bin/gh"])).toBe("/opt/homebrew/bin/gh");
    expect(await find("darwin", { PATH: "/usr/bin:/bin" }, ["/usr/local/bin/gh"])).toBe("/usr/local/bin/gh");
    expect(await find("darwin", { PATH: "/custom/bin:/usr/bin" }, ["/custom/bin/gh", "/opt/homebrew/bin/gh"])).toBe(
      "/custom/bin/gh",
    );
  });

  test("Windows looks for gh.exe on PATH (any case of the name) and in Program Files", async () => {
    expect(await find("win32", { Path: "C:\\Tools;D:\\bin" }, ["D:\\bin\\gh.exe"])).toBe("D:\\bin\\gh.exe");
    expect(await find("win32", { ProgramFiles: "C:\\Program Files" }, ["C:\\Program Files\\GitHub CLI\\gh.exe"])).toBe(
      "C:\\Program Files\\GitHub CLI\\gh.exe",
    );
    // A bare `gh` (a script or shim without .exe) is never run.
    expect(await find("win32", { Path: "C:\\Tools" }, ["C:\\Tools\\gh", "C:\\Tools\\gh.cmd"])).toBeUndefined();
  });

  test("Linux uses PATH and the usual places; a relative PATH entry is ignored", async () => {
    expect(await find("linux", { PATH: "/usr/local/bin" }, ["/usr/local/bin/gh"])).toBe("/usr/local/bin/gh");
    expect(await find("linux", { PATH: "." }, ["gh", "./gh"])).toBeUndefined();
    expect(await find("linux", { PATH: "/bin" }, ["/home/u/.local/bin/gh"])).toBe("/home/u/.local/bin/gh");
    expect(await find("linux", { PATH: "/bin" }, [])).toBeUndefined();
  });
});

describe("the real runner", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  test.skipIf(process.platform === "win32")(
    "starts gh without a shell, with the arguments as given and no token in its environment",
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "fake-gh-"));
      dirs.push(dir);
      const bin = path.join(dir, "bin");
      await mkdir(bin);
      const dump = path.join(dir, "dump.json");
      await writeFile(
        path.join(bin, "gh"),
        `#!/bin/sh\nnode -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({args: process.argv.slice(2), env: process.env, cwd: process.cwd()}))' "${dump}" "$@"\n`,
      );
      await chmod(path.join(bin, "gh"), 0o755);
      const run = createGhRunner({
        platform: process.platform,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_TOKEN: "secret-1", GITHUB_TOKEN: "secret-2" },
        homedir: () => dir,
        isExecutable: async (file) => file === path.join(bin, "gh"),
      });
      const tricky = "./a b$(touch pwned);`x`#alt";
      const result = await run(["issue", "edit", "7", "--attach", tricky], { timeoutMs: 20_000, cwd: dir });
      expect(result.exitCode).toBe(0);
      const seen = JSON.parse(await readFile(dump, "utf8")) as {
        args: string[];
        env: Record<string, string>;
        cwd: string;
      };
      expect(seen.args).toEqual(["issue", "edit", "7", "--attach", tricky]);
      expect(seen.env.GH_TOKEN).toBeUndefined();
      expect(seen.env.GITHUB_TOKEN).toBeUndefined();
      expect(seen.env.GH_TELEMETRY).toBe("false");
      expect(await readdir(dir)).not.toContain("pwned");
      expect(await import("node:fs").then((fs) => fs.realpathSync(seen.cwd))).toBe(
        await import("node:fs").then((fs) => fs.realpathSync(dir)),
      );
    },
  );

  test.skipIf(process.platform === "win32")("a missing gh is reported, not thrown; a slow one is killed", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "fake-gh-"));
    dirs.push(dir);
    const none = createGhRunner({
      platform: process.platform,
      env: { PATH: dir },
      homedir: () => dir,
      isExecutable: async () => false,
    });
    expect(await none(["--version"], { timeoutMs: 1000 })).toMatchObject({ spawnError: "ENOENT", exitCode: null });
    await writeFile(path.join(dir, "gh"), "#!/bin/sh\nsleep 5\n");
    await chmod(path.join(dir, "gh"), 0o755);
    const slow = createGhRunner({
      platform: process.platform,
      env: { PATH: `${dir}:/bin:/usr/bin` },
      homedir: () => dir,
      isExecutable: async (file) => file === path.join(dir, "gh"),
    });
    expect(await slow(["x"], { timeoutMs: 200 })).toMatchObject({ killed: true });
  });
});

describe("status probe", () => {
  const input = { host: "github.com", connectionLogin: "jstradej" };

  test("ok: version, signed-in account that matches the connection (case-insensitively)", async () => {
    const { run, calls } = scripted({ user: ok("JStradej\n") });
    const status = await createGhStatusProbe({ run, platform: "darwin" })(input);
    expect(status).toEqual({
      ok: true,
      reason: "ok",
      platform: "darwin",
      host: "github.com",
      minVersion: "2.99.0",
      version: "2.103.3",
      ghLogin: "JStradej",
      connectionLogin: "jstradej",
    });
    expect(calls.map(({ args }) => args)).toEqual([
      ["--version"],
      ["api", "user", "--hostname", "github.com", "--jq", ".login"],
    ]);
  });

  test("missing", async () => {
    const run: GhRunner = async () => ({ stdout: "", stderr: "", exitCode: null, killed: false, spawnError: "ENOENT" });
    expect(await createGhStatusProbe({ run, platform: "win32" })(input)).toMatchObject({
      ok: false,
      reason: "missing",
      platform: "win32",
    });
  });

  test("a spawn failure other than ENOENT names the error", async () => {
    const run: GhRunner = async () => ({ stdout: "", stderr: "", exitCode: null, killed: false, spawnError: "EACCES" });
    expect(await createGhStatusProbe({ run })(input)).toMatchObject({
      reason: "check-failed",
      detail: "The GitHub CLI could not be started (EACCES).",
    });
  });

  test("a slower, older probe does not overwrite a newer Check again result", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let versionCalls = 0;
    const run: GhRunner = async (args) => {
      if (args[0] === "--version") {
        versionCalls += 1;
        if (versionCalls === 1) await gate;
        return ok(VERSION);
      }
      return ok(versionCalls === 1 ? "old\n" : "new\n");
    };
    const status = createGhStatusProbe({ run });
    const first = status(input);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = await status({ ...input, refresh: true });
    expect(second.ghLogin).toBe("new");
    release();
    await first;
    expect((await status(input)).ghLogin).toBe("new");
  });

  test("too old", async () => {
    const { run, calls } = scripted({ version: ok("gh version 2.98.9 (2026-01-01)\n") });
    expect(await createGhStatusProbe({ run })(input)).toMatchObject({ reason: "too-old", version: "2.98.9" });
    expect(calls).toHaveLength(1);
  });

  test("not logged in", async () => {
    const { run } = scripted({
      user: failed("To get started with GitHub CLI, please run:  gh auth login"),
      auth: failed("You are not logged into any accounts on github.com"),
    });
    expect(await createGhStatusProbe({ run })(input)).toMatchObject({
      ok: false,
      reason: "not-logged-in",
      version: "2.103.3",
    });
  });

  test("wrong account", async () => {
    const { run } = scripted({ user: ok("someone-else\n") });
    expect(await createGhStatusProbe({ run })(input)).toMatchObject({
      ok: false,
      reason: "wrong-account",
      ghLogin: "someone-else",
      connectionLogin: "jstradej",
    });
  });

  test("an unknown connection login is not a mismatch", async () => {
    const { run } = scripted({});
    expect(await createGhStatusProbe({ run })({ host: "github.com" })).toMatchObject({ ok: true });
  });

  test("GitHub Enterprise Server is unsupported and gh is not even started", async () => {
    const { run, calls } = scripted({});
    expect(await createGhStatusProbe({ run })({ host: "ghe.example.com", connectionLogin: "x" })).toMatchObject({
      ok: false,
      reason: "unsupported-host",
    });
    expect(calls).toHaveLength(0);
  });

  test("a timeout is a failed check, not a missing or signed-out gh", async () => {
    const { run } = scripted({ user: { stdout: "", stderr: "", exitCode: null, killed: true } });
    expect(await createGhStatusProbe({ run })(input)).toMatchObject({
      ok: false,
      reason: "check-failed",
      detail: expect.stringContaining("in time"),
    });
  });

  test("an unreadable answer is a failed check and its detail is redacted", async () => {
    const { run } = scripted({
      user: failed("HTTP 502 https://api.github.com/user?jwt=abc.def.ghi"),
      auth: failed("boom"),
    });
    const status = await createGhStatusProbe({ run })(input);
    expect(status.reason).toBe("check-failed");
    expect(status.detail).not.toContain("jwt=abc");
  });

  test("answers are cached for 30 s per host, refresh bypasses, and the budget stays under the relay limit", async () => {
    let now = 1_000;
    const { run, calls } = scripted({});
    const probe = createGhStatusProbe({ run, now: () => now });
    await probe(input);
    await probe({ ...input, connectionLogin: "other" }).then((status) => expect(status.reason).toBe("wrong-account"));
    expect(calls).toHaveLength(2);
    now += GH_STATUS_CACHE_MS + 1;
    await probe(input);
    expect(calls).toHaveLength(4);
    await probe({ ...input, refresh: true });
    expect(calls).toHaveLength(6);
    expect(Math.max(...calls.map(({ timeoutMs }) => timeoutMs))).toBeLessThan(30_000);
    expect(calls.reduce((sum, { timeoutMs }) => sum + timeoutMs, 0) / 3).toBeLessThanOrEqual(25_000);
  });
});

describe("alt text and redaction", () => {
  test("alt text carries no #, line breaks, control characters or directories", () => {
    expect(sanitizeAttachmentAlt("a#b.png")).toBe("a b.png");
    expect(sanitizeAttachmentAlt("C:\\Users\\me\\shot #1.png")).toBe("shot 1.png");
    expect(sanitizeAttachmentAlt("x\n![y](http://evil)\r\t.png")).toBe("x ![y](http://evil) .png");
    expect(sanitizeAttachmentAlt("###")).toBe("attachment");
    expect(sanitizeAttachmentAlt("a".repeat(500))).toHaveLength(120);
  });

  test("signed URLs, tokens and control characters never survive", () => {
    const text = redactGhOutput(
      "\u001b[31mfailed\u001b[0m https://private-user-images.githubusercontent.com/1/x.png?jwt=eyJabc.def.ghi and https://s3.amazonaws.com/b?X-Amz-Signature=abc123&X-Amz-Expires=300 token ghp_abcdefghijklmnopqrstuvwxyz0123456789 Authorization: Bearer abc",
    );
    for (const secret of ["jwt=", "eyJabc", "X-Amz", "abc123", "ghp_abcdef", "Bearer abc", "\u001b"])
      expect(text).not.toContain(secret);
    expect(text).toContain("failed");
  });

  test("a bare jwt or X-Amz parameter is redacted without a literal $1", () => {
    const text = redactGhOutput("bad jwt=abc.def X-Amz-Signature=zzz");
    expect(text).toBe("bad jwt=<redacted> X-Amz-Signature=<redacted>");
  });
});

describe("upload timeout", () => {
  test("scales with the file size between 120 s and 15 minutes", () => {
    expect(ghUploadTimeoutMs(1024)).toBe(120_000);
    expect(ghUploadTimeoutMs(100 * 1024 * 1024)).toBe(400_000);
    expect(ghUploadTimeoutMs(10 * 1024 * 1024 * 1024)).toBe(15 * 60_000);
  });
});

describe("uploading", () => {
  const png = { type: "png" as const, bytes: Uint8Array.from([1, 2, 3]) };

  async function withTmp<T>(body: (tmp: string) => Promise<T>) {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "gh-attach-test-"));
    try {
      return await body(tmp);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  test("one gh call per file, in order, with a generated name and only the sanitized alt after #", async () => {
    await withTmp(async (tmp) => {
      const seen: Array<{ args: string[]; cwd?: string; files: string[]; bytes: number[] }> = [];
      const run: GhRunner = async (args, { cwd }) => {
        const files = await readdir(cwd!);
        seen.push({
          args,
          cwd,
          files,
          bytes: [...(await readFile(path.join(cwd!, args[6]!.slice(2).split("#")[0]!)))],
        });
        return ok("https://github.com/o/r/issues/7\n");
      };
      const results = await uploadAttachmentsWithGh(
        { run, tmpdir: () => tmp },
        {
          host: "github.com",
          repository: "o/r",
          issueNumber: 7,
          files: [
            { name: "screen #1.png", ...png },
            { name: "../../etc/pass#wd\n.png", ...png },
          ],
        },
      );
      expect(results).toEqual([
        { name: "screen #1.png", state: "uploaded" },
        { name: "../../etc/pass#wd\n.png", state: "uploaded" },
      ]);
      expect(seen.map(({ args }) => args)).toEqual([
        ["issue", "edit", "7", "--repo", "github.com/o/r", "--attach", "./attachment-1.png#screen 1.png"],
        ["issue", "edit", "7", "--repo", "github.com/o/r", "--attach", "./attachment-2.png#pass wd .png"],
      ]);
      // Never a body flag: gh keeps the body and appends the attachment.
      for (const { args } of seen) expect(args.some((arg) => arg.startsWith("--body"))).toBe(false);
      expect(seen[0]!.cwd).toMatch(/strideterm-gh-attach-/);
      expect(seen[0]!.bytes).toEqual([1, 2, 3]);
    });
  });

  test("each file gets its own exact result; a timeout is uncertain; a failure keeps the redacted gh message", async () => {
    await withTmp(async (tmp) => {
      const { run } = scripted({
        edit: [
          ok(),
          failed("HTTP 422: file too large https://x.example/a?X-Amz-Signature=zzz"),
          { stdout: "", stderr: "", exitCode: null, killed: true },
          ok(),
        ],
      });
      const progress: Array<[number, string[]]> = [];
      const results = await uploadAttachmentsWithGh(
        { run, tmpdir: () => tmp },
        {
          host: "github.com",
          repository: "o/r",
          issueNumber: 1,
          files: ["a", "b", "c", "d"].map((name) => ({ name: `${name}.png`, ...png })),
          onProgress: (index, done) => void progress.push([index, done.map(({ state }) => state)]),
        },
      );
      expect(results.map(({ name, state }) => [name, state])).toEqual([
        ["a.png", "uploaded"],
        ["b.png", "failed"],
        ["c.png", "uncertain"],
        ["d.png", "uploaded"],
      ]);
      expect(results[1]!.message).toContain("file too large");
      expect(results[1]!.message).not.toContain("zzz");
      expect(results[2]!.message).toContain("Check the issue on GitHub");
      expect(progress.at(-1)).toEqual([4, ["uploaded", "failed", "uncertain", "uploaded"]]);
    });
  });

  test("the staging directory is removed after success, after failures and when staging throws", async () => {
    await withTmp(async (tmp) => {
      await uploadAttachmentsWithGh(
        { run: scripted({}).run, tmpdir: () => tmp },
        { host: "github.com", repository: "o/r", issueNumber: 1, files: [{ name: "a.png", ...png }] },
      );
      expect(await readdir(tmp)).toEqual([]);
      await uploadAttachmentsWithGh(
        { run: scripted({ edit: failed("no") }).run, tmpdir: () => tmp },
        { host: "github.com", repository: "o/r", issueNumber: 1, files: [{ name: "a.png", ...png }] },
      );
      expect(await readdir(tmp)).toEqual([]);
      const boom: GhRunner = vi.fn(async () => {
        throw new Error("spawn exploded");
      });
      await expect(
        uploadAttachmentsWithGh(
          { run: boom, tmpdir: () => tmp },
          { host: "github.com", repository: "o/r", issueNumber: 1, files: [{ name: "a.png", ...png }] },
        ),
      ).rejects.toThrow("spawn exploded");
      expect(await readdir(tmp)).toEqual([]);
    });
  });

  test("a gh that disappeared fails the file with a clear message", async () => {
    await withTmp(async (tmp) => {
      const run: GhRunner = async () => ({
        stdout: "",
        stderr: "",
        exitCode: null,
        killed: false,
        spawnError: "ENOENT",
      });
      const [result] = await uploadAttachmentsWithGh(
        { run, tmpdir: () => tmp },
        { host: "github.com", repository: "o/r", issueNumber: 1, files: [{ name: "a.png", ...png }] },
      );
      expect(result).toMatchObject({ state: "failed", message: expect.stringContaining("not installed") });
    });
  });
});
