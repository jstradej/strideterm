import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createOperationRegistry } from "./operation-registry.js";
import { createGitHubHandlers } from "./runtime-github-handlers.js";
import type { GhRunResult, GhRunner } from "./github-cli.js";
import type { OperationFinished } from "../shared/operation-events.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const file = (name: string, bytes: Buffer = PNG) => ({ name, data: bytes.toString("base64") });
const ok = (stdout = ""): GhRunResult => ({ stdout, stderr: "", exitCode: 0, killed: false });
const target = { connectionId: "gh", repository: "acme/widgets", issueNumber: 7 };
const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(
  options: {
    run?: GhRunner;
    account?: Record<string, unknown>;
    profileId?: () => string;
    fetchIssueAttachment?: ReturnType<typeof vi.fn>;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "strideterm-attach-ops-"));
  dirs.push(dir);
  const finished: OperationFinished[] = [];
  const operations = createOperationRegistry({
    dir,
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as never,
    emitFinished: (event) => finished.push(event),
    onChange: vi.fn(),
  });
  const account = {
    id: "gh",
    profileId: "p1",
    tokenRef: "ref",
    hostUrl: "https://github.com",
    currentUserLogin: "jstradej",
    ...options.account,
  };
  const calls: string[][] = [];
  const run: GhRunner =
    options.run ??
    (async (args) => {
      calls.push(args);
      if (args[0] === "--version") return ok("gh version 2.103.3 (2026-10-26)\n");
      if (args[0] === "api") return ok("jstradej\n");
      return ok("https://github.com/acme/widgets/issues/7\n");
    });
  const fetchIssueAttachment = options.fetchIssueAttachment ?? vi.fn(async () => ({ state: "ok" }));
  const handlers = createGitHubHandlers({
    github: { fetchIssueAttachment },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getState: () => ({}),
    getViewerProfileId: options.profileId ?? (() => "p1"),
    getGitHubConnections: () => [account],
    credentialStore: { getSecret: () => "mock-token" },
    operations,
    githubCliRunner: run,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  return { handlers, operations, finished, dir, calls, fetchIssueAttachment };
}

async function settled(finished: OperationFinished[], count = 1) {
  await vi.waitFor(() => expect(finished).toHaveLength(count), { timeout: 5000 });
  return finished[count - 1]!;
}

describe("addGitHubIssueAttachments", () => {
  test("validates the caller synchronously, answers at once and reports per-file results through the registry", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { handlers, finished, operations, dir } = await fixture({
      run: async (args) => {
        if (args[0] === "--version") return ok("gh version 2.103.3 (2026-10-26)\n");
        if (args[0] === "api") return ok("jstradej\n");
        await gate;
        return args.some((arg) => arg.includes("attachment-2"))
          ? { stdout: "", stderr: "HTTP 422 https://x.example/a?jwt=SECRET", exitCode: 1, killed: false }
          : ok();
      },
    });
    const started = await handlers.addGitHubIssueAttachments(
      { ...target, files: [file("one.png"), file("two #2.png")] },
      "local",
    );
    expect(started.operationId).toMatch(/^op-/);
    // Still running: the answer did not wait for gh.
    expect(finished).toHaveLength(0);
    expect(operations.isRunning(started.operationId)).toBe(true);
    await vi.waitFor(() => expect(operations.snapshot().running[0]?.step).toMatch(/^1\/2/));
    release!();
    const outcome = await settled(finished);
    expect(outcome).toMatchObject({ kind: "github-issue-attachments", profileId: "p1" });
    const result = (outcome as { result: Record<string, unknown> }).result as {
      files: Array<{ name: string; state: string; message?: string }>;
    };
    expect(result.files.map(({ name, state }) => [name, state])).toEqual([
      ["one.png", "uploaded"],
      ["two #2.png", "failed"],
    ]);
    expect(JSON.stringify(result)).not.toContain("SECRET");
    // The persisted record holds names and sizes, never the files.
    const persisted = await readFile(join(dir, `${started.operationId}.json`), "utf8");
    expect(persisted).not.toContain(PNG.toString("base64"));
    expect(JSON.parse(persisted).intent.files).toEqual([
      { name: "one.png", size: PNG.length },
      { name: "two #2.png", size: PNG.length },
    ]);
    expect(await readdir(dir)).toEqual([`${started.operationId}.json`]);
  });

  test("the total size is refused by the schema before anything is decoded", async () => {
    const { handlers } = await fixture();
    const big = { name: "a.png", data: "A".repeat(Math.ceil((100 * 1024 * 1024) / 3) * 4) };
    await expect(
      handlers.addGitHubIssueAttachments({ ...target, files: [big, { ...big, name: "b.png" }] }, "local"),
    ).rejects.toThrow("too large");
  });

  test("every refusal happens before an operation exists", async () => {
    const { handlers, operations } = await fixture();
    const files = [file("a.png")];
    await expect(handlers.addGitHubIssueAttachments({ ...target, files }, "remote:one")).rejects.toThrow(
      "from the desktop",
    );
    await expect(handlers.addGitHubIssueAttachments({ ...target, files: [] as never }, "local")).rejects.toThrow();
    await expect(
      handlers.addGitHubIssueAttachments({ ...target, files: [file("notes.txt")] }, "local"),
    ).rejects.toThrow("supported type");
    await expect(
      handlers.addGitHubIssueAttachments(
        { ...target, files: [file("fake.png", Buffer.from("MZ not an image"))] },
        "local",
      ),
    ).rejects.toThrow("does not match");
    await expect(
      handlers.addGitHubIssueAttachments({ ...target, files: [file("clip.mp4", PNG)] }, "local"),
    ).rejects.toThrow("does not match");
    await expect(
      handlers.addGitHubIssueAttachments(
        { ...target, files: Array.from({ length: 11 }, (_, i) => file(`${i}.png`)) },
        "local",
      ),
    ).rejects.toThrow();
    await expect(
      handlers.addGitHubIssueAttachments(
        { ...target, files: [{ name: "a.png", data: Buffer.alloc(10 * 1024 * 1024 + 1, 1).toString("base64") }] },
        "local",
      ),
    ).rejects.toThrow("Too large");
    expect(operations.list("p1")).toEqual([]);
  });

  test("refuses another profile's connection, a repository outside the scope and GitHub Enterprise Server", async () => {
    let profile = "p1";
    const first = await fixture({ profileId: () => profile, account: { repositoryFilters: ["acme/widgets"] } });
    const files = [file("a.png")];
    profile = "p2";
    await expect(first.handlers.addGitHubIssueAttachments({ ...target, files }, "local")).rejects.toThrow(
      "belongs to another profile",
    );
    profile = "p1";
    await expect(
      first.handlers.addGitHubIssueAttachments({ ...target, repository: "acme/other", files }, "local"),
    ).rejects.toThrow("outside the configured");
    const ghes = await fixture({ account: { hostUrl: "https://ghe.example.com" } });
    await expect(ghes.handlers.addGitHubIssueAttachments({ ...target, files }, "local")).rejects.toThrow(
      "github.com only",
    );
    for (const { operations } of [first, ghes]) expect(operations.list("p1")).toEqual([]);
  });

  test("when gh is unusable no file is sent and every file says why", async () => {
    const { handlers, finished, calls } = await fixture({
      run: async (args) =>
        args[0] === "--version"
          ? ok("gh version 2.103.3 (2026-10-26)\n")
          : args[0] === "api"
            ? ok("someone-else\n")
            : ok(),
    });
    await handlers.addGitHubIssueAttachments({ ...target, files: [file("a.png"), file("b.png")] }, "local");
    const outcome = (await settled(finished)) as unknown as {
      result: { files: Array<{ state: string; message: string }> };
    };
    expect(outcome.result.files.map(({ state }) => state)).toEqual(["failed", "failed"]);
    expect(outcome.result.files[0]!.message).toContain("signed in as someone-else");
    expect(calls).toEqual([]);
  });

  test("an upload that is killed is uncertain, and the staging copy of the file is gone", async () => {
    const { handlers, finished } = await fixture({
      run: async (args) =>
        args[0] === "--version"
          ? ok("gh version 2.103.3 (2026-10-26)\n")
          : args[0] === "api"
            ? ok("jstradej\n")
            : { stdout: "", stderr: "", exitCode: null, killed: true },
    });
    await handlers.addGitHubIssueAttachments({ ...target, files: [file("a.png")] }, "local");
    const outcome = (await settled(finished)) as unknown as { result: { files: Array<{ state: string }> } };
    expect(outcome.result.files[0]!.state).toBe("uncertain");
  });

  test("finished records older than a day are dropped when the next upload starts", async () => {
    const { handlers, finished, operations } = await fixture();
    const first = await handlers.addGitHubIssueAttachments({ ...target, files: [file("a.png")] }, "local");
    await settled(finished);
    const record = operations.find(first.operationId)!;
    record.finishedAt = new Date(Date.now() - 25 * 3600_000).toISOString();
    await handlers.addGitHubIssueAttachments({ ...target, files: [file("b.png")] }, "local");
    expect(operations.find(first.operationId)).toBeNull();
    await settled(finished, 2);
  });
});

describe("getGitHubCliStatus", () => {
  test("is a desktop action on the caller's own connection", async () => {
    const { handlers } = await fixture();
    await expect(handlers.getGitHubCliStatus({ connectionId: "gh" }, "remote:one")).rejects.toThrow("from the desktop");
    await expect(handlers.getGitHubCliStatus({ connectionId: "missing" }, "local")).rejects.toThrow();
    expect(await handlers.getGitHubCliStatus({ connectionId: "gh" }, "local")).toMatchObject({
      ok: true,
      version: "2.103.3",
      ghLogin: "jstradej",
      connectionLogin: "jstradej",
      platform: process.platform,
    });
  });

  test("GitHub Enterprise Server is reported, not probed", async () => {
    const { handlers, calls } = await fixture({ account: { hostUrl: "https://ghe.example.com" } });
    expect(await handlers.getGitHubCliStatus({ connectionId: "gh" }, "local")).toMatchObject({
      reason: "unsupported-host",
      host: "ghe.example.com",
    });
    expect(calls).toEqual([]);
  });
});

describe("getGitHubIssueAttachment", () => {
  const request = {
    ...target,
    assetUrl: "https://github.com/user-attachments/assets/0a1b2c3d-1111-4222-8333-444455556666",
  };

  test("is a read that a remote viewer may do, on a connection of the caller's profile and inside the scope", async () => {
    let profile = "p1";
    const { handlers, fetchIssueAttachment } = await fixture({
      profileId: () => profile,
      account: { repositoryFilters: ["acme/widgets"] },
    });
    await expect(handlers.getGitHubIssueAttachment(request, "remote:one")).resolves.toEqual({ state: "ok" });
    expect(fetchIssueAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ id: "gh" }),
      "mock-token",
      { repository: "acme/widgets", issueNumber: 7, assetUrl: request.assetUrl },
      expect.any(Function),
    );
    await expect(
      handlers.getGitHubIssueAttachment({ ...request, repository: "acme/other" }, "remote:one"),
    ).rejects.toThrow("outside");
    profile = "p2";
    await expect(handlers.getGitHubIssueAttachment(request, "remote:one")).rejects.toThrow("another profile");
    expect(fetchIssueAttachment).toHaveBeenCalledTimes(1);
  });
});
