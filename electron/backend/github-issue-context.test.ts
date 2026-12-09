import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { gitHubIssueContextPath } from "../shared/github-issue.js";
import { writeGitHubIssueContext } from "./github-issue-context.js";
import { execFileText } from "./process-utils.js";

test("writes an ignored GitHub issue preview and leaves an edited copy intact on retry", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "strideterm-issue-context-"));
  const git = async (args: string[]) => (await execFileText("git", args, { cwd: root })).stdout;
  const issue = {
    title: "Handle expired sessions",
    url: "https://github.com/acme/web/issues/42",
    state: "open" as const,
    body: "A session has expired.",
  };
  const file = path.join(root, gitHubIssueContextPath);
  try {
    await git(["init", "-q"]);
    await writeGitHubIssueContext(root, git, issue);
    const saved = await readFile(file, "utf8");
    expect(saved).toContain(issue.url);
    expect(saved).toContain(issue.body);
    expect((await git(["status", "--porcelain"])).trim()).toBe("");
    await expect(writeGitHubIssueContext(root, git, issue)).resolves.toBeUndefined();
    await writeFile(file, "Edited locally");
    await expect(writeGitHubIssueContext(root, git, issue)).rejects.toThrow("context file was changed");
    expect(await readFile(file, "utf8")).toBe("Edited locally");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
