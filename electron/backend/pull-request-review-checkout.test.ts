import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { AzureDevOpsManager } from "./azure-devops-manager.js";
import { GitHubManager } from "./github-manager.js";
import { createAzureReviewStore } from "./azure-review-store.js";
import { execFileText } from "./process-utils.js";

type GitHubOptions = NonNullable<ConstructorParameters<typeof GitHubManager>[0]>;
type AzureOptions = NonNullable<ConstructorParameters<typeof AzureDevOpsManager>[0]>;
const directories: string[] = [];
const credentialStore = {
  getSecret: () => "fixture-token",
  setSecret: async () => {},
  hasSecret: () => true,
  deleteSecret: async () => {},
  listRefs: () => ["test:token"],
  isEncryptionAvailable: () => true,
};

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileText(
    "git",
    ["-c", "user.name=Review Test", "-c", "user.email=review@example.com", ...args],
    { cwd },
  );
  return result.stdout.trim();
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    const target = path.resolve(directory);
    if (
      path.dirname(target) !== path.resolve(os.tmpdir()) ||
      !path.basename(target).startsWith("strideterm-pr-checkout-")
    ) {
      throw new Error("Refusing to remove an unexpected fixture directory.");
    }
    await fs.rm(target, { recursive: true, force: true });
  }
});

test("creates and recovers a reserved GitHub Quick Fix worktree from a local fixture repository", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-pr-checkout-"));
  directories.push(root);
  const seed = path.join(root, "seed");
  const cache = path.join(root, "cache");
  await git(root, ["init", "-b", "main", seed]);
  // No background maintenance: its short-lived lock file can fail a clone of this folder.
  await git(seed, ["config", "maintenance.auto", "false"]);
  await fs.writeFile(path.join(seed, "tracked.txt"), "issue checkout base\n");
  await git(seed, ["add", "tracked.txt"]);
  await git(seed, ["commit", "-m", "Seed issue checkout"]);
  const expectedHeadSha = await git(seed, ["rev-parse", "HEAD"]);
  await git(root, ["clone", seed, cache]);

  const reviewStore = await createAzureReviewStore(path.join(root, "review.json"));
  const manager = new GitHubManager({
    credentialStore: credentialStore as GitHubOptions["credentialStore"],
    reviewStore: reviewStore as unknown as GitHubOptions["reviewStore"],
  });
  const connection = {
    id: "gh",
    hostUrl: "https://github.com",
    tokenRef: "test:token",
    profileId: "default",
    reviewRoot: path.join(root, "review-root"),
  };
  manager.setSnapshot({ ...manager.getSnapshot(), connections: [connection] });
  vi.spyOn(manager, "ensureCacheRepo").mockResolvedValue(cache);
  const reserveCheckout = vi.fn(async ({ rootPath }: { rootPath: string }) => {
    await expect(fs.stat(rootPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  const options = {
    state: { workspaces: [], tabTemplates: [] },
    connectionId: connection.id,
    owner: "acme",
    repo: "web",
    baseBranch: "main",
    newBranchName: "fix/issue-44",
  };
  const { workspace } = await manager.openQuickFixWorkspace({ ...options, reserveCheckout });
  const cwd = String(workspace.cwd);
  expect(reserveCheckout).toHaveBeenCalledExactlyOnceWith({ rootPath: cwd, cacheRepoPath: cache, expectedHeadSha });
  expect(await git(cwd, ["branch", "--show-current"])).toBe("fix/issue-44");
  expect(await git(cwd, ["rev-parse", "HEAD"])).toBe(expectedHeadSha);
  expect((await fs.readFile(path.join(cwd, "tracked.txt"), "utf8")).replace(/\r\n/g, "\n")).toBe(
    "issue checkout base\n",
  );

  const interruptedOptions = { ...options, newBranchName: "fix/issue-45" };
  const interrupted: { reservation?: { rootPath: string; cacheRepoPath: string; expectedHeadSha: string } } = {};
  await expect(
    manager.openQuickFixWorkspace({
      ...interruptedOptions,
      reserveCheckout: async (checkout) => {
        interrupted.reservation = checkout;
        throw new Error("Interrupted after recording checkout reservation");
      },
    }),
  ).rejects.toThrow("Interrupted after recording checkout reservation");
  const { reservation } = interrupted;
  if (!reservation) throw new Error("The checkout reservation was missing.");
  await expect(fs.stat(reservation.rootPath)).rejects.toMatchObject({ code: "ENOENT" });

  // Recovery verifies the configured origin locally and never fetches it.
  await git(cache, ["remote", "set-url", "origin", "https://github.com/acme/web"]);
  await expect(
    manager.openQuickFixWorkspace({ ...interruptedOptions, recoverCheckout: reservation }),
  ).resolves.toMatchObject({ workspace: { cwd: reservation.rootPath } });
  expect(await git(reservation.rootPath, ["branch", "--show-current"])).toBe(interruptedOptions.newBranchName);
  expect(await git(reservation.rootPath, ["rev-parse", "HEAD"])).toBe(expectedHeadSha);

  const recoverCheckout = { rootPath: cwd, cacheRepoPath: cache, expectedHeadSha };
  await expect(manager.openQuickFixWorkspace({ ...options, recoverCheckout })).resolves.toMatchObject({
    workspace: { cwd },
  });
  expect(await git(cache, ["worktree", "list", "--porcelain"])).toContain("branch refs/heads/fix/issue-44");
  await fs.writeFile(path.join(cwd, "tracked.txt"), "preserve local edits\n");
  await expect(manager.openQuickFixWorkspace({ ...options, recoverCheckout })).rejects.toThrow(
    "checkout could not be confirmed",
  );
  expect(await fs.readFile(path.join(cwd, "tracked.txt"), "utf8")).toBe("preserve local edits\n");
});

test.each(["github", "azure-devops"] as const)(
  "%s automated reviews create separate real worktrees and preserve existing edits",
  async (provider) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-pr-checkout-"));
    directories.push(root);
    const seed = path.join(root, "seed");
    const cache = path.join(root, "cache");
    await git(root, ["init", "-b", "main", seed]);
    // No background maintenance: its short-lived lock file can fail a clone of this folder.
    await git(seed, ["config", "maintenance.auto", "false"]);
    await fs.writeFile(path.join(seed, "tracked.txt"), "base\n");
    await git(seed, ["add", "."]);
    await git(seed, ["commit", "-m", "base"]);
    await git(seed, ["checkout", "-b", "feature"]);
    await fs.writeFile(path.join(seed, "tracked.txt"), "feature\n");
    await git(seed, ["commit", "-am", "feature"]);
    const sourceHead = await git(seed, ["rev-parse", "HEAD"]);
    await git(root, ["clone", seed, cache]);

    const reviewStore = await createAzureReviewStore(path.join(root, "review.json"));
    const manager =
      provider === "github"
        ? new GitHubManager({
            credentialStore: credentialStore as GitHubOptions["credentialStore"],
            reviewStore: reviewStore as unknown as GitHubOptions["reviewStore"],
          })
        : new AzureDevOpsManager({
            credentialStore: credentialStore as AzureOptions["credentialStore"],
            reviewStore: reviewStore as unknown as AzureOptions["reviewStore"],
          });
    vi.spyOn(manager, "ensureCacheRepo").mockResolvedValue(cache);
    const options = {
      summary: {
        prKey: "connection:repo:42",
        connectionId: "connection",
        repository: { id: "repo", owner: "acme", name: "web", remoteUrl: "https://github.com/acme/web.git" },
        sourceRepository: {
          id: "repo",
          name: "web",
          fullName: "acme/web",
          remoteUrl: "https://github.com/acme/web.git",
          sameAsTarget: true,
          canPush: null,
        },
        project: { id: "project", name: "Team" },
        pullRequest: { id: 42, number: 42, sourceRefName: "refs/heads/feature", targetRefName: "refs/heads/main" },
      },
      connection: {
        id: "connection",
        hostUrl: "https://github.com",
        orgUrl: "https://dev.azure.com/acme",
        login: "me@example.com",
        tokenRef: "test:token",
      },
      token: "fixture-token",
      reviewRoot: path.join(root, "review-root"),
    };
    const prepare = (isolatedId?: string) =>
      manager instanceof GitHubManager
        ? manager.prepareManagedReviewCheckout({ ...options, isolatedId })
        : manager.prepareManagedReviewCheckout({ ...options, isolatedId });

    const existing = await prepare();
    await fs.writeFile(path.join(existing.rootPath, "tracked.txt"), "do not alter my edits\n");
    const existingBranch = await git(existing.rootPath, ["branch", "--show-current"]);
    const first = await prepare("first");
    const second = await prepare("second");

    expect(new Set([existing.rootPath, first.rootPath, second.rootPath]).size).toBe(3);
    expect(await git(first.rootPath, ["branch", "--show-current"])).not.toBe(
      await git(second.rootPath, ["branch", "--show-current"]),
    );
    for (const checkout of [existing, first, second]) {
      expect(checkout.mode).toBe("managed-worktree");
      expect(await git(checkout.rootPath, ["rev-parse", "HEAD"])).toBe(sourceHead);
    }
    expect(await git(first.rootPath, ["status", "--porcelain"])).toBe("");
    expect(await git(second.rootPath, ["status", "--porcelain"])).toBe("");
    expect(await git(existing.rootPath, ["branch", "--show-current"])).toBe(existingBranch);
    expect(await fs.readFile(path.join(existing.rootPath, "tracked.txt"), "utf8")).toBe("do not alter my edits\n");
    expect(await git(existing.rootPath, ["status", "--porcelain"])).toContain("tracked.txt");
  },
);
