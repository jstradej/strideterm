import { cpSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, onTestFinished } from "vitest";

function paths(root: string) {
  return {
    root,
    remote: path.join(root, "remote.git"),
    seed: path.join(root, "seed"),
    checkout: path.join(root, "checkout"),
  };
}

const cleanup = (root: string) => rm(root, { recursive: true, force: true, maxRetries: 5 });

/** Build the same two commits once per suite. Each test can rewrite both
 * branches, delete its checkout or force-push without affecting another test. */
export function useReviewGitRepos(
  git: (cwd: string, args: string[]) => string | Promise<string>,
  branch: string,
  files: { main: string; feature: string },
) {
  let template: string;
  beforeAll(async () => {
    template = await mkdtemp(path.join(os.tmpdir(), "strideterm-review-template-"));
    const { remote, seed, checkout } = paths(template);
    // A background maintenance lock must never be copied into a fixture.
    await git(template, ["init", "--bare", "-b", "main", remote]);
    await git(remote, ["config", "maintenance.auto", "false"]);
    await git(template, ["clone", "-c", "maintenance.auto=false", remote, seed]);
    await writeFile(path.join(seed, "a.txt"), files.main);
    await git(seed, ["add", "."]);
    await git(seed, ["commit", "-m", "A"]);
    await git(seed, ["push", "origin", "HEAD:refs/heads/main"]);
    await git(seed, ["checkout", "-b", "feature"]);
    await writeFile(path.join(seed, "f.txt"), files.feature);
    await git(seed, ["add", "."]);
    await git(seed, ["commit", "-m", "feature 1"]);
    await git(seed, ["push", "origin", "feature"]);
    await git(template, ["clone", remote, checkout]);
    await git(checkout, ["checkout", "-b", branch, "origin/feature"]);
  });
  afterAll(async () => {
    if (template) await cleanup(template);
  });

  return async () => {
    const repos = paths(await mkdtemp(path.join(os.tmpdir(), "strideterm-review-git-")));
    onTestFinished(() => cleanup(repos.root));
    cpSync(template, repos.root, { recursive: true });
    // Both clones still point to the template's absolute remote path.
    for (const cwd of [repos.seed, repos.checkout]) {
      await git(cwd, ["remote", "set-url", "origin", repos.remote]);
    }
    return repos;
  };
}
