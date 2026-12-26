import { test, expect, type Page } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { assertNoErrors, openApp, pickOption } from "./helpers.js";

const root = "/home/user/projects/web-app";

async function openWorktreeDialog(page: Page, mock: { url: string; token: string }) {
  await page.setViewportSize({ width: 1780, height: 940 });
  await openApp(page, mock);
  await page.locator('button.tab[data-view-id="git:ws-app"]').click();
  await page.getByTestId("new-worktree-button").click();
  await expect(page.getByRole("heading", { name: "New worktree" })).toBeVisible();
}

test("starting branch picker submits a local branch ref and its commit", async ({ page }) => {
  let state: unknown;
  const mock = await startMockServer({
    fixture: "mobile-git",
    patchState(payload) {
      payload.workspace.workspace = payload.appState.workspaces[0];
      payload.git.workspaces["ws-app"].commitCount = 2;
      state = payload;
    },
  });
  try {
    const fullCommit = "c".repeat(40);
    await page.route("**/api/git/list-branches", (route) =>
      route.fulfill({
        json: {
          ok: true,
          current: "main",
          local: [{ name: "release/1.2", lastCommit: "ccccccc", fullCommit, lastSubject: "Release candidate" }],
          remotes: [],
        },
      }),
    );
    await page.route("**/api/git/preview-worktree-path", (route) =>
      route.fulfill({ json: "/repo/.strideterm/tree/hotfix" }),
    );
    await page.route("**/api/git/create-worktree", (route) => route.fulfill({ json: state }));
    await openWorktreeDialog(page, mock);

    await pickOption(page.getByRole("button", { name: "Starting branch" }), "release/1.2");
    await expect(page.locator(".worktree-commit")).toContainText("Release candidate");
    await page.locator('.dialog input[name="name"]').fill("hotfix");
    const request = page.waitForRequest("**/api/git/create-worktree");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    expect((await request).postDataJSON()).toMatchObject({
      workspaceId: "ws-app",
      rootPath: root,
      name: "hotfix",
      baseRef: "refs/heads/release/1.2",
      baseCommit: fullCommit,
    });
    await expect(page.getByRole("heading", { name: "New worktree" })).toBeHidden();
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("multi-root worktree creation reloads branches and previews for the selected repository", async ({ page }) => {
  let state: unknown;
  const mock = await startMockServer({
    fixture: "mobile-git",
    patchState(payload) {
      const workspace = payload.appState.workspaces[0];
      workspace.gitRoots = ["/repo/api", "/repo/web"];
      payload.workspace.workspace = workspace;
      payload.git.workspaces["ws-app"].commitCount = 2;
      state = payload;
    },
  });
  try {
    const requests: Array<Record<string, unknown>> = [];
    await page.route("**/api/git/list-branches", (route) => {
      const body = route.request().postDataJSON();
      requests.push(body);
      const isWeb = body.rootPath === "/repo/web";
      return route.fulfill({
        json: {
          ok: true,
          current: isWeb ? "web-main" : "api-main",
          local: [
            {
              name: isWeb ? "web-next" : "api-next",
              lastCommit: isWeb ? "eeeeeee" : "ddddddd",
              fullCommit: (isWeb ? "e" : "d").repeat(40),
              lastSubject: isWeb ? "Web refresh" : "API refresh",
            },
          ],
          remotes: [],
        },
      });
    });
    await page.route("**/api/git/preview-worktree-path", (route) => {
      const body = route.request().postDataJSON();
      return route.fulfill({ json: `${body.rootPath}/.strideterm/tree/${body.name}` });
    });
    await page.route("**/api/git/create-worktree", (route) => route.fulfill({ json: state }));
    await openWorktreeDialog(page, mock);

    await expect(page.getByText("The worktree is created inside the selected repository.")).toBeVisible();
    await pickOption(page.getByRole("button", { name: "Repository" }), "web");
    await expect.poll(() => requests.at(-1)?.rootPath).toBe("/repo/web");
    await pickOption(page.getByRole("button", { name: "Starting branch" }), "web-next");
    await page.locator('.dialog input[name="name"]').fill("web-feature");
    await expect(page.locator(".worktree-destination")).toContainText("/repo/web/.strideterm/tree/web-feature");
    const request = page.waitForRequest("**/api/git/create-worktree");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    expect((await request).postDataJSON()).toMatchObject({
      workspaceId: "ws-app",
      rootPath: "/repo/web",
      name: "web-feature",
      baseRef: "refs/heads/web-next",
      baseCommit: "e".repeat(40),
    });
    await expect(page.getByRole("heading", { name: "New worktree" })).toBeHidden();
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("stale starting branch keeps the dialog open, then refresh and retry succeeds", async ({ page }) => {
  let state: unknown;
  let branchLoads = 0;
  const creates: string[] = [];
  const mock = await startMockServer({
    fixture: "mobile-git",
    patchState(payload) {
      payload.workspace.workspace = payload.appState.workspaces[0];
      payload.git.workspaces["ws-app"].commitCount = 2;
      state = payload;
    },
  });
  try {
    await page.route("**/api/git/list-branches", (route) => {
      branchLoads += 1;
      const moved = branchLoads > 1;
      return route.fulfill({
        json: {
          ok: true,
          current: "main",
          local: [
            {
              name: "feature/stale",
              lastCommit: moved ? "9999999" : "1111111",
              fullCommit: (moved ? "9" : "1").repeat(40),
              lastSubject: moved ? "Updated after refresh" : "Old commit",
            },
          ],
          remotes: [],
        },
      });
    });
    await page.route("**/api/git/preview-worktree-path", (route) =>
      route.fulfill({ json: "/repo/.strideterm/tree/stale-retry" }),
    );
    await page.route("**/api/git/create-worktree", (route) => {
      creates.push(route.request().postDataJSON().baseCommit);
      if (creates.length === 1)
        return route.fulfill({ status: 409, body: "Starting branch changed; refresh branches and try again." });
      return route.fulfill({ json: state });
    });
    await openWorktreeDialog(page, mock);

    await pickOption(page.getByRole("button", { name: "Starting branch" }), "feature/stale");
    await page.locator('.dialog input[name="name"]').fill("stale-retry");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await expect(page.locator(".dialog__error")).toContainText("Starting branch changed");
    await expect(page.getByRole("heading", { name: "New worktree" })).toBeVisible();

    await page.getByRole("button", { name: "Refresh branches" }).click();
    await expect.poll(() => branchLoads).toBe(2);
    await pickOption(page.getByRole("button", { name: "Starting branch" }), "feature/stale");
    await expect(page.locator(".worktree-commit")).toContainText("Updated after refresh");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await expect(page.getByRole("heading", { name: "New worktree" })).toBeHidden();
    expect(creates).toEqual(["1".repeat(40), "9".repeat(40)]);
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("a task is handed to an agent: derived name, one request, Ctrl+Enter", async ({ page }) => {
  let state: unknown;
  const mock = await startMockServer({
    fixture: "mobile-git",
    patchState(payload) {
      payload.workspace.workspace = payload.appState.workspaces[0];
      payload.git.workspaces["ws-app"].commitCount = 2;
      payload.appState.tabTemplates = [{ id: "claude", title: "Claude Code", command: "claude", icon: "terminal" }];
      payload.meta.capabilities = { ...payload.meta.capabilities, worktreeAgent: true };
      state = payload;
    },
  });
  try {
    await page.route("**/api/git/list-branches", (route) =>
      route.fulfill({ json: { ok: true, current: "main", local: [], remotes: [] } }),
    );
    await page.route("**/api/git/preview-worktree-path", (route) =>
      route.fulfill({ json: "/repo/.strideterm/tree/oprav-nacitani" }),
    );
    await page.route("**/api/git/create-worktree", (route) => route.fulfill({ json: state }));
    await openWorktreeDialog(page, mock);

    const task = page.getByLabel("What should be done?");
    await expect(task).toBeFocused();
    await task.fill("Oprav načítání");
    await expect(page.locator('.dialog input[name="name"]')).toHaveValue("oprav-nacitani");
    await expect(page.getByRole("button", { name: "Starting branch" })).toBeHidden();
    await expect(page.getByRole("button", { name: "Create and start" })).toBeEnabled();
    const request = page.waitForRequest("**/api/git/create-worktree");
    await task.press("Control+Enter");
    expect((await request).postDataJSON()).toMatchObject({
      name: "oprav-nacitani",
      agent: { agent: "claude", prompt: "Oprav načítání" },
    });
    await expect(page.getByRole("heading", { name: "New worktree" })).toBeHidden();
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});
