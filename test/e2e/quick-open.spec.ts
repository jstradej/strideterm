import { test, expect, type Page } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

async function openFilesWithKeyboard(page: Page) {
  await page.keyboard.press("Control");
  await page.keyboard.press("Control");
  await expect(page.getByRole("combobox", { name: "Search workspaces and tabs" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
}

test("Quick Open searches unopened folders and navigates to a line in a truncated listing", async ({ page }) => {
  const mock = await startMockServer({
    fixture: "workspace-grid",
    patchState: (payload) => {
      payload.appState.workspaceGrid = null;
      payload.workspace.workspace.activeViewId = "files:panel-files";
      payload.workspace.workspace.activePanelId = "panel-files";
      payload.appState.workspaces.find((ws: { id: string }) => ws.id === "ws-pr").activeViewId = "files:panel-files";
    },
  });
  try {
    const path = "src/deep/QuickOpenDialog.ts";
    const content = Array.from({ length: 140 }, (_, i) => "// line " + (i + 1)).join("\n");
    const actions: string[] = [];
    const requests: string[] = [];
    await page.route("**/api/file/search", async (r) => {
      const { query, action } = r.request().postDataJSON();
      actions.push(action);
      const paths =
        query === "qod"
          ? ["lib/QuickOpenDialog.ts", path]
          : query === "not-a-match"
            ? []
            : query === "deep qod"
              ? [path]
              : ["lib/QuickOpenDialog.ts"];
      const matches = paths.map((path) => ({ path, hits: [path.lastIndexOf("/") + 1] }));
      await r.fulfill({ json: { matches, count: matches.length, done: true, scanned: 110000, partial: false } });
    });
    await page.route("**/api/file/list", (r) =>
      r.fulfill({ json: { path: r.request().postDataJSON().relativePath, entries: [], truncated: true } }),
    );
    await page.route("**/api/file/info", (r) => {
      requests.push(r.request().postDataJSON().relativePath);
      return r.fulfill({ json: { stat: { isFile: true, size: content.length } } });
    });
    for (const endpoint of ["preview", "read"])
      await page.route("**/api/file/" + endpoint, (r) =>
        r.fulfill({ json: { kind: "text", content, mimeType: "text/plain" } }),
      );
    await page.route("**/api/file/git-status", (r) =>
      r.fulfill({ json: { isRepo: false, entries: {}, directories: {} } }),
    );
    await openApp(page, mock);
    await openFilesWithKeyboard(page);
    const input = page.getByRole("combobox", { name: "Find file" });
    await expect(input).toBeFocused();
    expect(actions).toEqual([]);
    await input.fill("qod");
    await expect(page.locator("#quick-files [role=option]")).toHaveCount(2);
    await expect(page.locator("#quick-files mark").first()).toHaveText("Q");
    await input.press("ArrowDown");
    await expect(page.locator("#quick-files [aria-selected=true]")).toContainText("src/deep");
    await input.fill("deep qod:108:4");
    await input.press("Enter");
    await expect(input).toBeHidden();
    await expect(page.locator(".file-manager__editor-tab").filter({ hasText: "QuickOpenDialog.ts" })).toBeVisible();
    await expect(page.locator(".file-editor .view-lines")).toContainText("108");
    await expect(page.locator('.file-tree [aria-selected="true"]')).toHaveText("QuickOpenDialog.ts");
    expect(requests).toEqual([path]);
    await expect.poll(() => actions.at(-1)).toBe("cancel");
    await page.getByRole("button", { name: "Find file in project" }).click();
    await expect(input).toBeFocused();
    await expect(page.locator("#quick-files [aria-selected=true]")).toContainText("src/deep");
    await input.fill("not-a-match");
    await expect(page.getByText("No matching files.", { exact: false })).toBeVisible();
    await input.fill("notes");
    await input.fill("lib qod");
    await expect(page.locator("#quick-files [aria-selected=true]")).toContainText("lib");
    await input.clear();
    await expect.poll(() => actions.at(-1)).toBe("cancel");
    await input.fill("lib qod");
    await page.getByRole("option").filter({ hasText: "lib" }).click();
    await expect(input).toBeHidden();
    expect(requests.at(-1)).toBe("lib/QuickOpenDialog.ts");
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("live results keep the chosen path, fit small screens and stop on Escape", async ({ page }, testInfo) => {
  const mock = await startMockServer({
    fixture: "workspace-grid",
    patchState: (state) => {
      state.appState.workspaceGrid = null;
    },
  });
  try {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const actions: string[] = [];
    const copied: string[] = [];
    await page.exposeFunction("recordPath", (path: string) => copied.push(path));
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: (window as Window & { recordPath?: (_path: string) => Promise<void> }).recordPath },
      });
    });
    const first = "apps/frontend/src/components/dialogs/QuickOpenDialog.vue";
    const second = "apps/backend/src/components/dialogs/QuickOpenDialog.vue";
    const later = "ui/QuickOpenDialog.vue";
    await page.route("**/api/file/search", async (route) => {
      const { action } = route.request().postDataJSON();
      actions.push(action);
      if (action === "next") await hold;
      const paths = action === "start" ? [first, second] : [later, first, second];
      const matches = paths.map((path) => {
        const base = path.lastIndexOf("/") + 1;
        return { path, hits: [base, base + 5, base + 9] };
      });
      await route.fulfill({
        json: { matches, count: matches.length, done: action !== "start", scanned: 500000, partial: false },
      });
    });
    await openApp(page, mock);
    await openFilesWithKeyboard(page);
    const input = page.getByRole("combobox", { name: "Find file" });
    await input.fill("qod");
    const dialog = page.getByRole("dialog", { name: "Find file in project" });
    await expect(dialog.getByRole("option")).toHaveCount(2);
    await input.press("ArrowDown");
    await expect(dialog.locator(".selected-path")).toHaveText(second);
    const copy = dialog.getByRole("button", { name: "Copy selected path" });
    await copy.click();
    await expect(dialog.getByRole("button", { name: "Path copied" })).toBeVisible();
    expect(copied).toEqual([second]);
    await expect(input).toBeFocused();
    await input.press("ArrowUp");
    await expect(copy).toBeVisible();
    await input.press("ArrowDown");
    release();
    await expect(dialog.getByRole("option")).toHaveCount(3);
    await expect(dialog.getByRole("option", { selected: true })).toHaveAttribute("title", second);
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 720 });
      await expect(dialog).toBeVisible();
      expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      const screenshot = await dialog.screenshot({ path: testInfo.outputPath("results-" + width + ".png") });
      await testInfo.attach("results-" + width, { body: screenshot, contentType: "image/png" });
    }
    await input.press("Escape");
    await expect(dialog).toBeHidden();
    await expect.poll(() => actions.at(-1)).toBe("cancel");
    expect(actions).toEqual(["start", "next", "cancel"]);
    // Delay the next batch until after the picker is gone. It must not issue another request.
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await page.route("**/api/file/search", async (route) => {
      const { action } = route.request().postDataJSON();
      actions.push(action);
      if (action === "next") await slow;
      await route.fulfill({ json: { matches: [], count: 0, done: false, scanned: 0, partial: false } });
    });
    await openFilesWithKeyboard(page);
    await input.fill("slow");
    await expect.poll(() => actions.at(-1)).toBe("next");
    await input.press("Escape");
    await expect.poll(() => actions.at(-1)).toBe("cancel");
    finish();
    await expect(dialog).toBeHidden();
    expect(actions.slice(3)).toEqual(["start", "next", "cancel"]);
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("empty Down browses the project, pages and completes the chosen path with line and column", async ({
  page,
}, testInfo) => {
  const mock = await startMockServer({
    fixture: "workspace-grid",
    patchState: (payload) => {
      payload.appState.workspaceGrid = null;
      payload.workspace.workspace.activeViewId = "files:panel-files";
      payload.workspace.workspace.activePanelId = "panel-files";
      payload.appState.workspaces.find((ws: { id: string }) => ws.id === "ws-pr").activeViewId = "files:panel-files";
    },
  });
  try {
    const path = "src/my folder/demo.ts";
    const paths = [...Array.from({ length: 60 }, (_, i) => "folder/file-" + i + ".ts"), "lib/demo.ts", path];
    const actions: string[] = [];
    await page.route("**/api/file/search", (route) => {
      const { action, offset = 0, query } = route.request().postDataJSON();
      actions.push(action);
      const files = query ? paths.slice(-2) : paths;
      return route.fulfill({
        json: {
          matches: files.slice(offset, offset + 60).map((path) => ({ path, hits: [] })),
          done: true,
          partial: false,
          scanned: paths.length,
          count: files.length,
        },
      });
    });
    const requested: string[] = [];
    await page.route("**/api/file/list", (route) =>
      route.fulfill({
        json: {
          path: route.request().postDataJSON().relativePath,
          entries: [{ kind: "file", name: "demo.ts", relativePath: path }],
          truncated: false,
        },
      }),
    );
    await page.route("**/api/file/git-status", (route) =>
      route.fulfill({ json: { isRepo: false, entries: {}, directories: {} } }),
    );
    for (const endpoint of ["preview", "read"])
      await page.route("**/api/file/" + endpoint, (route) => {
        requested.push(route.request().postDataJSON().relativePath);
        return route.fulfill({
          json: {
            kind: "text",
            content: Array.from({ length: 160 }, (_, i) => "// line " + (i + 1)).join("\n"),
            mimeType: "text/plain",
          },
        });
      });
    await openApp(page, mock);
    await openFilesWithKeyboard(page);
    const input = page.getByRole("combobox", { name: "Find file" });
    const dialog = page.getByRole("dialog", { name: "Find file in project" });
    const current = dialog.getByRole("option", { selected: true });
    await expect(input).toBeFocused();
    expect(actions).toEqual([]);
    await input.press("ArrowDown");
    await expect(current).toHaveAttribute("title", paths[0]);
    await input.press("ArrowDown");
    await expect(current).toHaveAttribute("title", paths[1]);
    await input.press("PageDown");
    await expect(current).toHaveAttribute("title", "lib/demo.ts");
    await dialog.getByRole("button", { name: "Previous page" }).click();
    await expect(current).toHaveAttribute("title", paths[0]);
    await dialog.getByRole("button", { name: "Recent files" }).click();
    await expect.poll(() => actions.at(-1)).toBe("cancel");
    await dialog.getByRole("button", { name: "All files" }).click();
    await expect(dialog.getByRole("option")).toHaveCount(60);
    await dialog.getByRole("button", { name: "Next page" }).click();
    await expect(dialog.getByRole("option")).toHaveCount(2);
    await dialog.screenshot({ path: testInfo.outputPath("browse.png") });
    await input.fill("demo");
    await expect(current).toHaveAttribute("title", "lib/demo.ts");
    await input.press("Home");
    await input.press("ArrowRight");
    await expect(input).toHaveValue("demo");
    await input.press("End");
    await input.press("ArrowDown");
    await input.press("ArrowRight");
    await expect(input).toHaveValue(path + ":");
    await input.pressSequentially("108");
    await input.press("ArrowRight");
    await input.pressSequentially("4");
    await expect(input).toHaveValue(path + ":108:4");
    await expect(current).toHaveAttribute("title", path);
    await dialog.screenshot({ path: testInfo.outputPath("complete.png") });
    await input.press("Enter");
    await expect(input).toBeHidden();
    await expect(page.locator(".file-editor .view-lines")).toContainText("108");
    expect(requested.at(-1)).toBe(path);
    await page.getByRole("button", { name: "Find file in project" }).click();
    await expect(current).toHaveAttribute("title", path);
    await input.press("ArrowDown");
    await expect(dialog.getByRole("button", { name: "Recent files" })).toHaveAttribute("aria-pressed", "true");
    await dialog.getByRole("button", { name: "All files" }).click();
    await expect(dialog.getByRole("option")).toHaveCount(60);
    await input.press("Escape");
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

for (const source of ["terminal", "git", "without Files", "terminal with PNG"]) {
  test("First Enter reveals the nested file from " + source, async ({ page }, testInfo) => {
    const mock = await startMockServer({
      fixture: "workspace-grid",
      patchState: (payload) => {
        payload.appState.workspaceGrid = null;
        for (const ws of [
          payload.workspace.workspace,
          payload.appState.workspaces.find((w: { id: string }) => w.id === "ws-pr"),
        ]) {
          if (source === "git") ws.activeViewId = "git:ws-pr";
          if (source === "without Files")
            ws.panels = ws.panels.filter((p: { command: string }) => p.command !== "__files__");
        }
      },
    });
    try {
      const image = source === "terminal with PNG";
      const path = image
        ? "test/e2e/interactive.spec.js-snapshots/tab-picker-open-chromium-win32.png"
        : "src/assets/fonts/LICENSE.txt";
      const filename = path.split("/").at(-1)!;
      await page.route("**/api/file/search", (route) =>
        route.fulfill({ json: { matches: [{ path, hits: [] }], done: true, count: 1, scanned: 1, partial: false } }),
      );
      await page.route("**/api/file/list", (route) => {
        const folder = route.request().postDataJSON().relativePath;
        const prefix = folder ? folder + "/" : "";
        const name = path.slice(prefix.length).split("/")[0];
        const entries = [{ name, kind: name === filename ? "file" : "directory", relativePath: prefix + name }];
        if (!folder)
          for (let i = 0; i < 80; i++)
            entries.push({ name: "folder" + i, kind: "directory", relativePath: "folder" + i });
        return route.fulfill({ json: { path: folder, entries } });
      });
      if (image) {
        const fm = await import("../../electron/backend/file-manager.js");
        fm.setAllowedRootsResolver(() => [process.cwd()]);
        await page.route("**/api/file/preview", async (route) => {
          const request = route.request().postDataJSON();
          const json = await fm.readFilePreview(
            process.cwd(),
            request.relativePath,
            request.quickView ? {} : undefined,
          );
          return route.fulfill({ json });
        });
      } else {
        const content = Array.from({ length: 140 }, (_, i) => "Line " + (i + 1)).join("\n");
        for (const endpoint of ["preview", "read"])
          await page.route("**/api/file/" + endpoint, (r) =>
            r.fulfill({ json: { kind: "text", content, mimeType: "text/plain" } }),
          );
      }
      await page.route("**/api/file/git-status", (r) =>
        r.fulfill({ json: { isRepo: false, entries: {}, directories: {} } }),
      );
      await openApp(page, mock);
      await openFilesWithKeyboard(page);
      const input = page.getByRole("combobox", { name: "Find file" });
      await input.fill(image ? "tab-picker" : "license:108");
      await input.press("Enter");
      await expect(input).toBeHidden({ timeout: 4000 });
      if (image) {
        const img = page.getByRole("img", { name: filename });
        await expect(img).toBeVisible();
        await expect(img).toHaveJSProperty("naturalWidth", 1280);
        await expect(img).toHaveJSProperty("naturalHeight", 720);
        await page.screenshot({ path: testInfo.outputPath("image.png") });
      } else await expect(page.locator(".file-editor .view-lines")).toContainText("108", { timeout: 4000 });
      const selected = page.locator('.file-tree [aria-selected="true"]');
      await expect(selected).toHaveText(filename);
      await expect(selected).toBeInViewport();
      await expect(page.locator('.file-tree [aria-expanded="true"]')).toHaveCount(3);
      if (source === "terminal") await page.screenshot({ path: testInfo.outputPath("revealed.png") });
      assertNoErrors(page);
    } finally {
      await page.close();
      await mock.close();
    }
  });
}

test.describe("Mobile Quick Open", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test("opens from the tab picker and reopens the same file from Explorer on HTTP", async ({ page }, testInfo) => {
    const mock = await startMockServer({
      fixture: "workspace-grid",
      patchState: (payload) => {
        payload.appState.workspaceGrid = null;
      },
    });
    try {
      await page.addInitScript(() => Object.defineProperty(crypto, "randomUUID", { value: undefined, writable: true }));
      const path = "demo.ts";
      const actions: string[] = [];
      await page.route("**/api/file/search", (route) => {
        actions.push(route.request().postDataJSON().action);
        return route.fulfill({
          json: { matches: [{ path, hits: [] }], done: true, count: 1, scanned: 1, partial: false },
        });
      });
      await page.route("**/api/file/list", (route) =>
        route.fulfill({ json: { path: "", entries: [{ name: path, kind: "file", relativePath: path }] } }),
      );
      for (const endpoint of ["preview", "read"])
        await page.route("**/api/file/" + endpoint, (r) =>
          r.fulfill({ json: { kind: "text", content: "hello", mimeType: "text/plain" } }),
        );
      await page.route("**/api/file/git-status", (r) =>
        r.fulfill({ json: { isRepo: false, entries: {}, directories: {} } }),
      );
      await openApp(page, mock);
      await page.locator('[data-role="mobile-tab-picker-trigger"]').tap();
      const menu = page.locator(".mobile-tab-picker__dropdown");
      await expect(menu).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("mobile-menu.png") });
      await menu.getByRole("button", { name: "Find file in project" }).tap();
      const input = page.getByRole("combobox", { name: "Find file" });
      await expect(input).toBeFocused();
      expect(actions).toEqual([]);
      await input.fill("demo");
      await page.getByRole("option", { name: /demo.ts/ }).tap();
      const editor = page.locator(".file-editor .view-lines");
      await expect(editor).toContainText("hello");
      await page.getByRole("button", { name: "Explorer", exact: true }).tap();
      await expect(page.locator('.file-tree [aria-selected="true"]')).toHaveText(path);
      await page.getByRole("button", { name: "Find file in project" }).tap();
      await page.getByRole("option", { name: /demo.ts/ }).tap();
      await expect(editor).toContainText("hello");
      expect(actions).toEqual(["start", "cancel"]);
      assertNoErrors(page);
    } finally {
      await page.close();
      await mock.close();
    }
  });
});

for (const width of [390, 1280]) {
  test(
    "Unified search switches between files and connected issue providers at " + width + "px",
    async ({ page }, testInfo) => {
      const { readFile } = await import("node:fs/promises");
      const fixture = JSON.parse(
        await readFile(new URL("../fixtures/github-pr-inbox-rich.json", import.meta.url), "utf8"),
      );
      const mock = await startMockServer({
        fixture: "workspace-grid",
        patchState: (payload) => {
          payload.appState.workspaceGrid = null;
          payload.github = fixture.github;
          payload.gitlab = {
            connections: [
              {
                id: "gl-1",
                label: "GitLab",
                hostUrl: "https://gitlab.example",
                enabled: true,
                profileId: "default",
                currentUserId: "42",
              },
            ],
          };
          payload.appState.settings.integrations.gitea = {
            enabled: true,
            connections: [
              {
                id: "gt-1",
                label: "Gitea test",
                hostUrl: "https://gitea.example",
                enabled: true,
                profileId: "default",
                repositoryFilters: [],
              },
            ],
          };
        },
      });
      try {
        await page.route("**/api/gitlab/issues/projects", (route) =>
          route.fulfill({ json: { projects: [], partial: false } }),
        );
        await page.route("**/api/gitlab/issues/search", (route) =>
          route.fulfill({ json: { issues: [], partial: false } }),
        );
        await page.route("**/api/gitea/request", (route) =>
          route.fulfill({
            json:
              route.request().postDataJSON().operation === "repositories"
                ? { repositories: [{ fullName: "acme/widgets" }] }
                : { items: [], partial: false },
          }),
        );
        const searches: string[] = [];
        const actions: string[] = [];
        let release!: () => void;
        const pendingJira = new Promise<void>((resolve) => {
          release = resolve;
        });
        await page.route("**/api/jira/**", async (route) => {
          const path = new URL(route.request().url()).pathname;
          if (path === "/api/jira/search") {
            searches.push(route.request().postData() || "");
            await pendingJira;
            return route.fulfill({ json: { issues: [], nudged: 0 } });
          }
          return route.fulfill({
            json:
              path === "/api/jira/connections"
                ? [
                    {
                      id: "jira-work",
                      profileId: "default",
                      enabled: true,
                      label: "Work Jira",
                      webUrl: "https://jira.example",
                      issueKeyPrefixes: ["WEB"],
                    },
                  ]
                : { issues: [], nudged: 0 },
          });
        });
        await page.route("**/api/github/issue-search", (route) => {
          searches.push(route.request().postData() || "");
          return route.fulfill({ json: { issues: [], exact: false, partial: false } });
        });
        await page.route("**/api/file/search", (route) => {
          actions.push(route.request().postDataJSON().action);
          return route.fulfill({ json: { matches: [], count: 0, done: true, scanned: 0, partial: false } });
        });
        await page.setViewportSize({ width, height: 844 });
        await openApp(page, mock);
        const trigger = page.getByRole("button", { name: "Search files, sessions and issues", exact: true });
        const group = page.getByRole("group", { name: "Search in", exact: true });
        const file = page.getByRole("combobox", { name: "Find file" });
        const sessions = page.getByRole("combobox", { name: "Search workspaces and tabs" });
        const expectCloseOnFirstRow = async (label = "Close") => {
          const dialog = page.getByRole("dialog").filter({ has: group });
          const close = dialog.getByRole("button", { name: label, exact: true });
          const firstTab = (await group.getByRole("button", { name: "Sessions", exact: true }).boundingBox())!;
          const bounds = (await dialog.boundingBox())!;
          const button = (await close.boundingBox())!;
          expect(Math.abs(button.y + button.height / 2 - (firstTab.y + firstTab.height / 2))).toBeLessThan(2);
          expect(bounds.x + bounds.width - (button.x + button.width)).toBeLessThanOrEqual(12);
          if (width === 390) {
            expect(button.width).toBeGreaterThanOrEqual(40);
            expect(button.height).toBeGreaterThanOrEqual(40);
          }
        };
        await trigger.click();
        await expect(sessions).toBeFocused();
        await expectCloseOnFirstRow();
        await group.getByRole("button", { name: "Files" }).click();
        await expect(file).toBeFocused();
        await expectCloseOnFirstRow();
        await expect(group.getByRole("button")).toHaveText(["Sessions", "Files", "Jira", "GitHub", "GitLab", "Gitea"]);
        await file.fill("internal-only.ts");
        await expect.poll(() => actions).toEqual(["start"]);
        await page.screenshot({ path: testInfo.outputPath("files.png") });
        const filesBox = (await page.locator("dialog.project-search").boundingBox())!;
        const expectSamePlace = async (panel: string) => {
          const box = (await page.locator(panel).boundingBox())!;
          for (const side of ["x", "y", "width"] as const)
            expect(Math.abs(box[side] - filesBox[side]), panel + " " + side).toBeLessThanOrEqual(1);
        };
        await group.getByRole("button", { name: "Sessions" }).click();
        await expect.poll(() => actions).toEqual(["start", "cancel"]);
        await expect(sessions).toBeFocused();
        await expectSamePlace(".navigator");
        await page.screenshot({ path: testInfo.outputPath("sessions.png") });
        await group.getByRole("button", { name: "Jira" }).click();
        const jira = page.getByRole("searchbox", { name: "Search Jira" });
        await expect(jira).toBeFocused();
        await expectCloseOnFirstRow("Close search");
        await expect(jira).toHaveValue("");
        await expectSamePlace(".jira-header-search__panel--unified");
        await jira.fill("login");
        await Promise.all([page.waitForRequest("**/api/jira/search"), jira.press("Enter")]);
        await page.screenshot({ path: testInfo.outputPath("jira.png") });
        await jira.press("Shift+Tab");
        const github = page.getByRole("searchbox", { name: "Search GitHub" });
        await expect(github).toBeFocused();
        await expect(github).toHaveValue("");
        release();
        await github.fill("#44");
        await Promise.all([page.waitForRequest("**/api/github/issue-search"), github.press("Enter")]);
        await page.screenshot({ path: testInfo.outputPath("github.png") });
        expect(searches).toHaveLength(2);
        expect(searches.join(" ")).not.toContain("internal-only");
        await github.fill("pending");
        await group.getByRole("button", { name: "Jira" }).click();
        await expect(jira).toHaveValue("");
        await expect(page.getByText("Searching Jira…")).toHaveCount(0);
        await group.getByRole("button", { name: "GitLab" }).click();
        const gitlab = page.getByRole("searchbox", { name: "Search GitLab" });
        await expect(gitlab).toHaveValue("");
        await gitlab.fill("payments");
        await Promise.all([page.waitForRequest("**/api/gitlab/issues/search"), gitlab.press("Enter")]);
        await group.getByRole("button", { name: "Gitea" }).click();
        const gitea = page.getByRole("searchbox", { name: "Search Gitea" });
        await expect(gitea).toHaveValue("");
        await gitea.fill("widgets");
        await Promise.all([
          page.waitForRequest(
            (request) => request.url().endsWith("/api/gitea/request") && request.postDataJSON().operation === "issues",
          ),
          gitea.press("Enter"),
        ]);
        await gitea.press("Shift+Tab");
        await expect(sessions).toBeFocused();
        await sessions.press("Shift+Tab");
        await expect(file).toBeFocused();
        for (const name of ["Jira", "GitHub", "GitLab", "Gitea", "Sessions", "Files"]) {
          await page.keyboard.press("Shift+Tab");
          await expect(group.getByRole("button", { name, exact: true })).toHaveAttribute("aria-pressed", "true");
          const field =
            name === "Files"
              ? file
              : name === "Sessions"
                ? sessions
                : page.getByRole("searchbox", { name: "Search " + name });
          await expect(field).toBeFocused();
        }
        await page.keyboard.press("Tab");
        await expect(page.getByRole("button", { name: "Close", exact: true })).toBeFocused();
        await page.keyboard.press("Shift+Tab");
        await expect(file).toBeFocused();
        await file.press("Escape");
        await expect(group).toBeHidden();
        await trigger.click();
        await expect(sessions).toBeFocused();
        await page.getByRole("button", { name: "Close", exact: true }).click();
        await expect(group).toBeHidden();
        await trigger.click();
        await group.getByRole("button", { name: "GitHub" }).click();
        await github.press("Escape");
        await expect(group).toBeHidden();
        assertNoErrors(page);
      } finally {
        await page.close();
        await mock.close();
      }
    },
  );
}

test("double Ctrl opens running sessions even in a project folder and Shift+Tab reaches Files", async ({ page }) => {
  const mock = await startMockServer({
    fixture: "workspace-grid",
    patchState: (payload) => {
      payload.appState.workspaceGrid = null;
      payload.attention.sessions = {
        "ws-pr:panel-claude": { workspaceId: "ws-pr", agentLike: true, activity: "running" },
      };
    },
  });
  try {
    await openApp(page, mock);
    await expect(page.getByRole("button", { name: "Search files and sessions", exact: true })).toBeVisible();
    const terminal = page.locator(".xterm-helper-textarea:visible").first();
    await terminal.focus();
    await page.keyboard.press("Control");
    await page.keyboard.press("Control");
    const file = page.getByRole("combobox", { name: "Find file" });
    const sessions = page.getByRole("combobox", { name: "Search workspaces and tabs" });
    const group = page.getByRole("group", { name: "Search in", exact: true });
    await expect(sessions).toBeFocused();
    await expect(group.getByRole("button")).toHaveText(["Sessions", "Files"]);
    await expect(page.getByRole("button", { name: "All", pressed: true, exact: true })).toBeVisible();
    await expect(page.getByRole("option", { selected: true })).toContainText("Claude Code");
    await expect(page.getByRole("button", { name: "Running 1" })).toBeVisible();
    await expect(file).toHaveCount(0);
    await sessions.press("Tab");
    await expect(sessions).toBeFocused();
    await group.getByRole("button", { name: "Sessions" }).focus();
    await page.keyboard.press("ArrowLeft");
    await expect(group.getByRole("button", { name: "Files" })).toBeFocused();
    await sessions.focus();
    await sessions.press("Shift+Tab");
    await expect(file).toBeFocused();
    await file.press("Escape");
    await expect(group).toBeHidden();
    await expect(terminal).toBeFocused();
    await page.keyboard.press("Control");
    await page.keyboard.press("Control");
    await expect(sessions).toBeFocused();
    await expect(page.getByRole("button", { name: "All", pressed: true, exact: true })).toBeVisible();
    await expect(page.getByRole("option", { selected: true })).toContainText("Claude Code");
    await sessions.press("Escape");
    await expect(group).toBeHidden();
    await expect(terminal).toBeFocused();
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

for (const tracker of [false, true]) {
  const name = tracker ? "Search files, sessions and issues" : "Search files and sessions";
  test(`a workspace without a folder opens Sessions directly${tracker ? " beside its issue tracker" : ""}`, async ({
    page,
  }) => {
    const mock = await startMockServer({
      fixture: "workspace-grid",
      patchState: (payload) => {
        payload.appState.workspaceGrid = null;
        payload.workspace.workspace.cwd = "";
        for (const ws of payload.appState.workspaces) ws.cwd = "";
        if (tracker)
          payload.github = { connections: [{ id: "gh-1", label: "GitHub", profileId: "default", enabled: true }] };
      },
    });
    try {
      await openApp(page, mock);
      const sessions = page.getByRole("combobox", { name: "Search workspaces and tabs" });
      const group = page.getByRole("group", { name: "Search in", exact: true });
      await page.keyboard.press("Control");
      await page.keyboard.press("Control");
      await expect(sessions).toBeFocused();
      await expect(group.getByRole("button")).toHaveText(tracker ? ["Sessions", "GitHub"] : ["Sessions"]);
      if (tracker) {
        const github = page.getByRole("searchbox", { name: "Search GitHub" });
        await sessions.press("Shift+Tab");
        await expect(github).toBeFocused();
        await github.press("Shift+Tab");
        await expect(sessions).toBeFocused();
        // The issue panel keeps its own dismissal: focus goes to the header button, not to the terminal.
        await sessions.press("Escape");
        await page.locator(".xterm-helper-textarea:visible").first().focus();
        await page.keyboard.press("Control");
        await page.keyboard.press("Control");
        await sessions.press("Shift+Tab");
        await github.press("Escape");
        await expect(page.getByRole("button", { name, exact: true })).toBeFocused();
        await page.keyboard.press("Control");
        await page.keyboard.press("Control");
        await expect(sessions).toBeFocused();
      }
      await sessions.press("Escape");
      await expect(group).toBeHidden();
      const trigger = page.getByRole("button", { name, exact: true });
      await trigger.click();
      await expect(sessions).toBeFocused();
      await sessions.press("Escape");
      await expect(trigger).toBeFocused();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator(".mobile-tab-picker__trigger").click();
      await page.getByRole("button", { name: "Search sessions" }).click();
      await expect(sessions).toBeFocused();
      assertNoErrors(page);
    } finally {
      await page.close();
      await mock.close();
    }
  });
}

test.describe("Mobile search with the keyboard open", () => {
  test.use({ hasTouch: true, isMobile: true });
  for (const { width, height, bottom, native } of [
    { width: 320, height: 568, bottom: 250, native: true },
    { width: 844, height: 390, bottom: 224, native: true },
    { width: 390, height: 844, bottom: 330, native: false },
  ])
    test(`keeps results reachable at ${width}x${height}`, async ({ page }, testInfo) => {
      const mock = await startMockServer({
        fixture: "workspace-grid",
        patchState: (payload) => {
          payload.appState.workspaceGrid = null;
          payload.github = { connections: [{ id: "gh-1", label: "GitHub", profileId: "default", enabled: true }] };
        },
      });
      try {
        await page.setViewportSize({ width, height });
        if (native)
          await page.addInitScript(() => {
            window.StridetermViewport = { postMessage: () => {} };
          });
        const matches = Array.from({ length: 60 }, (_, i) => ({
          path: `src/components/deeply/nested/folder/Component${i}.vue`,
          hits: [],
        }));
        await page.route("**/api/file/search", (route) =>
          route.fulfill({ json: { matches, count: 60, done: true, scanned: 60, partial: false } }),
        );
        await page.route("**/api/file/list", (route) => {
          const folder = route.request().postDataJSON().relativePath;
          const entries = matches.map(({ path }) => ({
            kind: "file",
            name: path.split("/").at(-1),
            relativePath: path,
          }));
          return route.fulfill({
            json: { path: folder, entries: folder === "src/components/deeply/nested/folder" ? entries : [] },
          });
        });
        for (const endpoint of ["preview", "read"])
          await page.route("**/api/file/" + endpoint, (r) =>
            r.fulfill({ json: { kind: "text", content: "hello", mimeType: "text/plain" } }),
          );
        await page.route("**/api/file/git-status", (r) =>
          r.fulfill({ json: { isRepo: false, entries: {}, directories: {} } }),
        );
        await openApp(page, mock);
        await page.getByRole("button", { name: "Search files, sessions and issues", exact: true }).tap();
        const navigator = page.getByRole("dialog", { name: "Session navigator" });
        await expect(navigator.getByRole("combobox")).toBeFocused();
        await expect(navigator.getByRole("button", { name: "Sessions", pressed: true })).toBeVisible();
        await expect(navigator.getByRole("option", { name: /Claude Code/ }).first()).toBeVisible();
        await navigator.getByRole("button", { name: "Files", exact: true }).tap();
        const input = page.getByRole("combobox", { name: "Find file" });
        const dialog = page.getByRole("dialog", { name: "Find file in project" });
        await expect(dialog).toHaveCSS("top", "8px");
        await input.fill("component");
        await page.evaluate(
          ({ width, height, bottom, native }) => {
            if (native) window.__stridetermViewport!.update({ width, height, bottom });
            else {
              Object.defineProperty(window.visualViewport, "height", { value: height - bottom, configurable: true });
              window.visualViewport!.dispatchEvent(new Event("resize"));
            }
          },
          { width, height, bottom, native },
        );
        const list = dialog.getByRole("listbox");
        await expect(list.getByRole("option")).toHaveCount(60);
        await expect(dialog).toHaveCSS("top", "8px");
        await page.screenshot({ path: testInfo.outputPath("keyboard.png") });
        expect(await dialog.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(height - bottom);
        expect(await list.evaluate((el) => el.clientHeight)).toBeGreaterThanOrEqual(34);
        await list.evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        expect(
          await list
            .getByRole("option")
            .last()
            .evaluate((el) => el.getBoundingClientRect().bottom),
        ).toBeLessThanOrEqual(height - bottom);
        await dialog.getByRole("button", { name: "GitHub", exact: true }).tap();
        const panel = page.locator(".jira-header-search__panel");
        await expect(panel.getByRole("searchbox")).toBeFocused();
        await expect(panel).toHaveCSS("top", "8px");
        expect(await panel.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(height - bottom);
        expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        await panel.getByRole("button", { name: "Files", exact: true }).tap();
        await expect(input).toBeFocused();
        await input.fill("component");
        const last = list.getByRole("option").last();
        await expect(last).toHaveAttribute("title", matches[59].path);
        await last.tap();
        await expect(dialog).toBeHidden();
        await expect(page.locator(".file-manager__editor-tab")).toContainText("Component59.vue");
        assertNoErrors(page);
      } finally {
        await page.close();
        await mock.close();
      }
    });
});
