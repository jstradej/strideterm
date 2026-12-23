import { test as base, expect, type Locator } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

type CleanupRequest = { token: string; branches: string[]; deleteBranches: boolean };
const test = base.extend<{ plan: { cleanup: Locator; requests: CleanupRequest[] }; expireFirstPlan: boolean }>({
  expireFirstPlan: false,
  plan: async ({ page, expireFirstPlan }, use) => {
    const requests: CleanupRequest[] = [];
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
      await page.exposeFunction("recordCleanup", (request: CleanupRequest) => {
        requests.push(request);
      });
      await page.evaluate((expireFirstPlan) => {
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
        let generation = 0;
        api.gitWorktreePlan = async () => ({
          ...plan,
          rows: removed ? [] : [{ ...row, merged: true, files: [], overlap: [], ahead: 0, behind: 0 }],
        });
        api.gitWorktreeCleanupPlan = async () => ({
          ...plan,
          token: "preview-" + ++generation,
          rows: [row, { ...row, branch: "running", path: "/repo-running", blocked: "Running terminal" }],
        });
        api.gitWorktreeCleanup = async (request: CleanupRequest) => {
          await (window as Window & { recordCleanup?: (request: CleanupRequest) => Promise<void> }).recordCleanup!(
            request,
          );
          if (expireFirstPlan && request.token === "preview-1") throw new Error("Cleanup preview expired");
          removed = true;
          return {
            results: [
              {
                branch: "fix",
                removed: true,
                branchDeleted: false,
                error: request.deleteBranches ? "Branch is in use" : "",
              },
            ],
          };
        };
      }, expireFirstPlan);
      await page.locator(".worktree-integrate__toggle").click();
      const cleanup = page.getByRole("region", { name: "Clean up merged worktrees" });
      await cleanup.getByRole("button", { name: "Review merged worktrees for cleanup" }).click();
      await expect(cleanup).toContainText("Running terminal");
      await use({ cleanup, requests });
    } finally {
      await page.close();
      await mock.close();
    }
  },
});

test("review merged worktrees, exclude a running terminal and retain the result after refresh", async ({
  page,
  plan: { cleanup, requests },
}) => {
  await cleanup.getByRole("button", { name: "Review 1 selected" }).click();
  await expect(cleanup).toContainText("Local branches will be kept");
  await cleanup.getByRole("button", { name: "Confirm cleanup" }).click();
  await expect(cleanup.getByRole("list", { name: "Cleanup results" })).toContainText("fix: removed");
  assertNoErrors(page);
  expect(requests).toMatchObject([{ token: "preview-1", branches: ["fix"], deleteBranches: false }]);
});

test("cancel keeps the plan editable and reports a retained branch separately from the removed worktree", async ({
  page,
  plan: { cleanup, requests },
}) => {
  const deleteBranches = cleanup.getByRole("checkbox", { name: "Delete local branches too" });
  const review = cleanup.getByRole("button", { name: "Review 1 selected" });
  await review.click();
  await expect(deleteBranches).toBeDisabled();
  await cleanup.getByRole("button", { name: "Cancel" }).click();
  await deleteBranches.check();
  expect(requests).toEqual([]);
  await review.click();
  await expect(cleanup).toContainText("Local branches will also be deleted");
  await cleanup.getByRole("button", { name: "Confirm cleanup" }).click();
  await expect(cleanup.getByRole("list", { name: "Cleanup results" })).toContainText(
    "fix: removed · branch kept (Branch is in use)",
  );
  expect(requests).toMatchObject([{ token: "preview-1", branches: ["fix"], deleteBranches: true }]);
  assertNoErrors(page);
});

test.describe("expired cleanup plan", () => {
  test.use({ expireFirstPlan: true });
  test("requires fresh confirmation and resets branch deletion before retry", async ({
    page,
    plan: { cleanup, requests },
  }) => {
    const deleteBranches = cleanup.getByRole("checkbox", { name: "Delete local branches too" });
    const review = cleanup.getByRole("button", { name: "Review 1 selected" });
    const confirm = cleanup.getByRole("button", { name: "Confirm cleanup" });
    await deleteBranches.check();
    await review.click();
    await confirm.click();
    await expect(cleanup.getByRole("alert")).toContainText("Cleanup preview expired");
    await expect(confirm).toHaveCount(0);
    await cleanup.getByRole("button", { name: "Review merged worktrees for cleanup" }).click();
    await expect(deleteBranches).not.toBeChecked();
    await review.click();
    await expect(cleanup).toContainText("Local branches will be kept");
    await confirm.click();
    await expect(cleanup.getByRole("list", { name: "Cleanup results" })).toContainText("fix: removed");
    expect(requests).toMatchObject([
      { token: "preview-1", branches: ["fix"], deleteBranches: true },
      { token: "preview-2", branches: ["fix"], deleteBranches: false },
    ]);
    assertNoErrors(page);
  });
});
