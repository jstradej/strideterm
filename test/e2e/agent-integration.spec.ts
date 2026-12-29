import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

test("navigate to an agent, inspect its result and review an integration plan", async ({ page }) => {
  const mock = await startMockServer({
    fixture: "mobile-git",
    patchState(payload) {
      const main = payload.appState.workspaces[0];
      main.panels[0].title = "Parser worker";
      payload.workspace.workspace = main;
      payload.taskRunner = {
        ...payload.taskRunner,
        "ws-app": {
          taskId: "run-1",
          state: "completed",
          description: "Fix parser edge cases",
          rounds: [{ judgeReason: "Parser fixed", checks: [{ label: "Parser tests", passed: true }] }],
        },
      };
      payload.git.workspaces["ws-app"].siblingWorktrees = [
        { path: main.cwd, branch: "main", isCurrent: true, isMainWorktree: true },
        { path: main.cwd + "-fix", branch: "fix", isCurrent: false, isMainWorktree: false },
      ];
    },
  });
  try {
    await page.setViewportSize({ width: 1550, height: 940 });
    await page.addInitScript(() => {
      const at = new Date().toISOString();
      localStorage.setItem(
        "strideterm-notifications-v2",
        JSON.stringify([
          {
            id: "test-result",
            workspaceId: "ws-app",
            workspaceName: "Web app",
            tabName: "Parser worker",
            viewId: "ws-app:worker",
            state: "finished",
            tier: 1,
            urgency: "normal",
            category: "task",
            meta: { profileId: "default" },
            firstAt: at,
            latestAt: at,
            snoozedUntil: 0,
            events: [
              {
                id: "parser-result",
                kind: "completed",
                title: "Task completed",
                body: "Parser fixed",
                at,
                tier: 1,
                urgency: "normal",
                reviewable: true,
              },
            ],
          },
        ]),
      );
    });
    await page.route("**/api/git/task-result", (route) =>
      route.fulfill({
        json: {
          baselineHead: "a".repeat(40),
          verifiedHead: "b".repeat(40),
          currentHead: "c".repeat(40),
          dirty: false,
          files: [{ path: "parser.ts", status: "M" }],
          diff: "+fixed",
          truncated: false,
        },
      }),
    );
    await page.route("**/api/git/worktree-plan", (route) =>
      route.fulfill({
        json: {
          targetBranch: "main",
          targetPath: "/repo",
          targetHead: "a".repeat(40),
          targetBlocked: "",
          rows: [
            {
              path: "/repo-fix",
              branch: "fix",
              head: "b".repeat(40),
              files: ["parser.ts"],
              overlap: [],
              ahead: 1,
              behind: 0,
              merged: false,
              blocked: "",
            },
          ],
        },
      }),
    );
    await openApp(page, mock);
    await page.getByRole("button", { name: /^Search files/ }).click();
    await page.getByRole("button", { name: "Sessions", exact: true }).click();
    const search = page.getByRole("combobox", { name: "Search workspaces and tabs" });
    await search.fill("Parser worker");
    await expect(page.getByRole("option", { name: /^Terminal Parser worker\b/ })).toBeVisible();
    await search.fill("Review task result");
    await expect(page.getByRole("option", { name: /Review task result/ })).toBeVisible();
    await search.press("Enter");
    await expect(search).not.toBeVisible();

    const details = page.locator(".notification-item__task-result");
    await expect(details).toHaveJSProperty("open", true);
    await expect(details).toContainText("Passed · Parser tests");
    await expect(details).toContainText("parser.ts");
    await expect(details).toContainText("changed since");
    await details.getByRole("button", { name: "Open Worktrees" }).click();
    const panel = page.locator(".worktree-integrate");
    await panel.getByRole("button", { name: /Merge several branches/ }).click();
    await panel.getByRole("checkbox").check();
    await panel.getByRole("button", { name: "Review 1 selected" }).click();
    await expect(panel.getByRole("button", { name: "Confirm integration" })).toBeVisible();
    await panel.getByRole("button", { name: "Cancel" }).click();
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});
