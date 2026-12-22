import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

const target = "/home/user/projects/web-fix";
for (const grid of [false, true]) {
  test(
    grid
      ? "Worktree Files reuses the target tab in a grid"
      : "Worktree Files creates a missing tab in the target workspace",
    async ({ page }) => {
      const mock = await startMockServer({
        fixture: "mobile-git",
        patchState(payload) {
          const state = payload.appState;
          const main = state.workspaces[0];
          payload.workspace.workspace = main;
          const second = {
            ...main,
            id: "ws-fix",
            name: "Web fix",
            cwd: target,
            panels: [{ ...main.panels[0], id: "shell-fix" }],
            activePanelId: "shell-fix",
          };
          if (grid) {
            second.panels.push({
              id: "files-fix",
              title: "Files",
              command: "__files__",
              shell: false,
              startup: "none",
            });
            state.workspaceGrid = { layout: "cols", cellWorkspaceIds: ["ws-app", "ws-fix"] };
          }
          state.workspaces.push(second);
          state.profiles[0].workspaceIds.push(second.id);
          state.profiles[0].projectIds.push(second.id);
          payload.git.workspaces["ws-app"].siblingWorktrees = [
            { path: main.cwd, branch: "main", isCurrent: true, isMainWorktree: true },
            { path: target, branch: "fix", isCurrent: false, isMainWorktree: false },
          ];
        },
      });
      try {
        await page.setViewportSize({ width: 1780, height: 900 });
        await page.route("**/api/file/list", (route) => {
          const { rootPath, relativePath } = route.request().postDataJSON();
          const name = rootPath === target && !relativePath ? "target-root.txt" : "other.txt";
          return route.fulfill({
            json: { path: relativePath, entries: [{ name, relativePath: name, kind: "file", size: 12 }] },
          });
        });
        await page.route("**/api/file/git-status", (route) => route.fulfill({ json: { isRepo: false } }));
        await openApp(page, mock);
        await page
          .locator(
            grid
              ? '.workspace-grid__cell button.tab[data-view-id="git:ws-app"]'
              : 'button.tab[data-view-id="git:ws-app"]',
          )
          .click();
        const trigger = page.locator(".git-view__tabs-trigger");
        await expect(page.locator(".git-view")).toBeVisible();
        if (await trigger.isVisible()) await trigger.click();
        await page.locator('.git-tabs [role="tab"]', { hasText: /^Worktrees/ }).click();
        const row = page.locator(".git-sibling-list li").filter({ hasText: target });
        await row.getByRole("button", { name: "Files", exact: true }).click();
        await expect(page.locator(".workspace-pane__body--files")).toContainText("target-root.txt");
        if (grid) {
          await expect(page.locator(".workspace-grid__cell")).toHaveCount(2);
          await expect(page.locator('.workspace-grid__cell button.tab[data-view-id="files:files-fix"]')).toBeVisible();
        }
        assertNoErrors(page);
      } finally {
        await page.close();
        await mock.close();
      }
    },
  );
}
