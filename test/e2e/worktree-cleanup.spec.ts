import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

test("review merged worktrees, exclude a running terminal and retain the result after refresh", async ({ page }) => {
  const mock = await startMockServer({
    fixture: "mobile-git",
    patchState(payload) {
      const main = payload.appState.workspaces[0];
      payload.workspace.workspace = main;
      payload.git.workspaces["ws-app"].siblingWorktrees = [
        { path: main.cwd, branch: "main", isCurrent: true, isMainWorktree: true },
        { path: main.cwd + "-fix", branch: "fix", isCurrent: false, isMainWorktree: false },
      ];
    },
  });
  try {
    await page.setViewportSize({ width: 1780, height: 940 });
    await openApp(page, mock);
    await page.locator('button.tab[data-view-id="git:ws-app"]').click();
    await expect(page.locator(".git-view")).toBeVisible();
    const tabs = page.locator(".git-view__tabs-trigger");
    if (await tabs.isVisible()) await tabs.click();
    await page.locator('.git-tabs [role="tab"]', { hasText: /^Worktrees/ }).click();
    await page.evaluate(() => {
      const app = (
        document.querySelector("#app") as unknown as {
          __vue_app__: {
            config: {
              globalProperties: {
                $pinia: { _s: Map<string, { getApi: () => Record<string, unknown> }> };
              };
            };
          };
        }
      ).__vue_app__.config.globalProperties.$pinia._s.get("app")!;
      const api = app.getApi();
      api.isRemote = false;
      const plan = { targetBranch: "main", targetPath: "/repo", targetHead: "a".repeat(40), targetBlocked: "" };
      const row = {
        path: "/repo-fix",
        branch: "fix",
        head: "b".repeat(40),
        blocked: "",
        bytes: 1024,
        lastActivityMs: null,
      };
      let removed = false;
      api.gitWorktreePlan = async () => ({
        ...plan,
        rows: removed ? [] : [{ ...row, merged: true, files: [], overlap: [], ahead: 0, behind: 0 }],
      });
      api.gitWorktreeCleanupPlan = async () => ({
        ...plan,
        token: "preview",
        rows: [row, { ...row, branch: "running", path: "/repo-running", blocked: "Running terminal" }],
      });
      api.gitWorktreeCleanup = async (request: { token: string; branches: string[]; deleteBranches: boolean }) => {
        if (request.token !== "preview" || request.branches.join(",") !== "fix" || request.deleteBranches)
          throw new Error("Incorrect selection");
        removed = true;
        return { results: [{ branch: "fix", removed: true, branchDeleted: false, error: "" }] };
      };
    });
    await page.locator(".worktree-integrate__toggle").click();
    const cleanup = page.getByRole("region", { name: "Clean up merged worktrees" });
    await cleanup.getByRole("button", { name: "Review merged worktrees for cleanup" }).click();
    await expect(cleanup).toContainText("Running terminal");
    await cleanup.getByRole("button", { name: "Review 1 selected" }).click();
    await expect(cleanup).toContainText("Local branches will be kept");
    await cleanup.getByRole("button", { name: "Confirm cleanup" }).click();
    await expect(cleanup.getByRole("list", { name: "Cleanup results" })).toContainText("fix: removed");
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});
