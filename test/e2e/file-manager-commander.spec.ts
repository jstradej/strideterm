import { test, expect, type Locator, type Page } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

type Entry = {
  name: string;
  relativePath: string;
  kind: "file" | "directory";
  size?: number;
  modifiedAt: string;
  extension?: string;
  isHidden: boolean;
};

const dir = (path: string, modifiedAt: string): Entry => {
  const name = path.split("/").pop()!;
  return { name, relativePath: path, kind: "directory", modifiedAt, isHidden: name.startsWith(".") };
};

const file = (path: string, size: number, modifiedAt: string): Entry => {
  const name = path.split("/").pop()!;
  const dot = name.lastIndexOf(".");
  return {
    name,
    relativePath: path,
    kind: "file",
    size,
    modifiedAt,
    extension: dot > 0 ? name.slice(dot) : "",
    isHidden: name.startsWith("."),
  };
};

const LONG_NAME = "very-long-filename-component-for-responsive-testing-purposes.config.ts";

const TREE: Record<string, Entry[]> = {
  "": [
    dir("src", "2026-10-28T09:14:00.000Z"),
    dir("docs", "2026-10-21T16:40:00.000Z"),
    dir("test", "2026-10-30T11:05:00.000Z"),
    dir(".github", "2026-09-02T08:00:00.000Z"),
    file("package.json", 2481, "2026-10-30T12:20:00.000Z"),
    file("README.md", 7340, "2026-10-12T10:00:00.000Z"),
    file("tsconfig.json", 612, "2026-08-19T14:31:00.000Z"),
    file("vite.config.ts", 1873, "2026-10-02T17:45:00.000Z"),
    file(".gitignore", 214, "2026-07-01T09:00:00.000Z"),
    file("archive.tar.gz", 4_812_340, "2026-10-01T22:10:00.000Z"),
    file("logo.png", 18_204, "2026-06-15T13:00:00.000Z"),
    file("notes.txt", 932, "2026-11-01T08:30:00.000Z"),
    file(LONG_NAME, 1402, "2026-10-29T19:59:00.000Z"),
  ],
  src: [
    dir("src/components", "2026-10-27T15:00:00.000Z"),
    dir("src/stores", "2026-10-26T10:30:00.000Z"),
    file("src/App.vue", 5120, "2026-10-28T09:14:00.000Z"),
    file("src/main.ts", 1288, "2026-10-30T12:19:00.000Z"),
    file("src/router.ts", 2210, "2026-10-14T11:11:00.000Z"),
    file("src/styles.css", 18_944, "2026-10-09T07:50:00.000Z"),
  ],
  "src/components": [
    file("src/components/Button.vue", 1650, "2026-10-27T15:00:00.000Z"),
    file("src/components/Dialog.vue", 4380, "2026-10-25T12:12:00.000Z"),
    file("src/components/FileList.vue", 9120, "2026-10-20T18:40:00.000Z"),
  ],
  docs: [
    dir("docs/images", "2026-10-03T09:00:00.000Z"),
    file("docs/architecture.md", 12_880, "2026-10-21T16:40:00.000Z"),
    file("docs/guide.md", 6402, "2026-10-18T13:05:00.000Z"),
    file("docs/faq.md", 2210, "2026-09-29T10:00:00.000Z"),
  ],
  test: [file("test/app.spec.ts", 3320, "2026-10-30T11:05:00.000Z")],
  ".github": [file(".github/ci.yml", 880, "2026-09-02T08:00:00.000Z")],
};

const README = `# strideterm

A multi-workspace terminal.

## Getting started

  npm install
  npm run dev

Open the Files tab and pick the Commander layout to browse
two folders side by side.
`;

async function expectContained(locator: Locator) {
  await expect(locator).toBeVisible();
  const bounds = await locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      bottom: rect.bottom,
      width: window.innerWidth,
      height: window.innerHeight,
      overflow: element.scrollWidth - element.clientWidth,
    };
  });
  expect(bounds.left).toBeGreaterThanOrEqual(0);
  expect(bounds.right).toBeLessThanOrEqual(bounds.width + 1);
  expect(bounds.bottom).toBeLessThanOrEqual(bounds.height + 1);
  expect(bounds.overflow).toBeLessThanOrEqual(1);
}

async function settle(page: Page) {
  await page.waitForTimeout(400);
}

async function expectNoPageOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
}

const row = (panel: Locator, label: string) =>
  panel.locator(".fcp__row", { has: panel.page().locator(".fcp__name", { hasText: label }) }).first();

test("Commander layout browses two panels, previews a file and fits every size and theme", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const mock = await startMockServer({
    fixture: "workspace-grid",
    patchState: (payload) => {
      payload.appState.workspaceGrid = null;
    },
  });
  try {
    await page.route("**/api/file/list", (route) => {
      const path = route.request().postDataJSON()?.relativePath || "";
      return route.fulfill({ json: { path, entries: TREE[path] || [] } });
    });
    await page.route("**/api/file/git-status", (route) =>
      route.fulfill({
        json: {
          isRepo: true,
          root: "C:/temp/test",
          entries: {
            "package.json": { status: "modified" },
            "src/main.ts": { status: "modified" },
            "notes.txt": { status: "untracked" },
          },
          directories: { src: "modified" },
        },
      }),
    );
    await page.route("**/api/file/preview", (route) => {
      const path = route.request().postDataJSON().relativePath as string;
      return route.fulfill({
        json: {
          kind: "text",
          content: path === "README.md" ? README : `// ${path}\nexport const value = 1;\n`,
          mimeType: "text/plain",
        },
      });
    });
    await page.route("**/api/file/read", (route) => {
      const path = route.request().postDataJSON().relativePath as string;
      return route.fulfill({
        json: { content: path === "README.md" ? README : `// ${path}\nexport const value = 1;\n` },
      });
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await openApp(page, mock);
    const filesTab = page.locator('.tab[data-view-id="files:panel-files"]');
    await filesTab.click();
    const layoutButton = page.getByRole("button", { name: "Commander layout" });
    await expect(layoutButton).toBeVisible();
    await layoutButton.click();
    const panels = page.locator(".fcp");
    await expect(panels).toHaveCount(2);
    await expect(layoutButton).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Toggle hidden files", exact: true }).click();

    const left = panels.nth(0);
    const right = panels.nth(1);
    await expect(row(left, "[.github]")).toBeVisible();
    await expect(left.locator(".fcp__row")).toHaveCount(13);

    // Browse into a folder and back, the cursor returns to the folder we came from.
    await row(left, "[src]").click();
    await page.keyboard.press("Enter");
    await expect(left.locator(".fcp__path")).toHaveText(`${await rootName(left)}/src/*.*`);
    await row(left, "[components]").click();
    await page.keyboard.press("Enter");
    await expect(left.locator(".fcp__path")).toContainText("src/components/*.*");
    await expect(left.locator(".fcp__row")).toHaveCount(4);
    await page.keyboard.press("Backspace");
    await expect(left.locator(".fcp__row--cursor .fcp__name")).toHaveText("[components]");
    await page.keyboard.press("Backspace");
    await expect(left.locator(".fcp__path")).not.toContainText("/src");
    await expect(left.locator(".fcp__row--cursor .fcp__name")).toHaveText("[src]");

    await row(left, "[docs]").dblclick();
    await expect(left.locator(".fcp__path")).toContainText("/docs/*.*");
    await page.keyboard.press("Backspace");
    await expect(left.locator(".fcp__path")).not.toContainText("/docs");

    // Mark one file (a check replaces its icon) and open docs in the right panel.
    await row(left, "package.json").click();
    await page.keyboard.press("Insert");
    await expect(left.locator(".fcp__row--marked")).toHaveCount(1);
    await expect(left.locator(".fcp__status")).toContainText("2.4 k / ");
    await page.keyboard.press("Tab");
    await expect(right).toHaveClass(/fcp--active/);
    await row(right, "[docs]").click();
    await page.keyboard.press("Enter");
    await expect(right.locator(".fcp__path")).toContainText("docs/*.*");
    await expect(row(left, "package.json").locator(".fcp__c--git")).toHaveText("M");
    await expect(row(left, "notes.txt").locator(".fcp__c--git")).toHaveText("U");
    await page.keyboard.press("Tab");
    await expect(left).toHaveClass(/fcp--active/);

    const sizes = [
      { name: "desktop-1440x900", width: 1440, height: 900 },
      { name: "laptop-1024x768", width: 1024, height: 768 },
      { name: "tablet-768x1024", width: 768, height: 1024 },
      { name: "phone-390x844", width: 390, height: 844 },
      { name: "phone-landscape-844x390", width: 844, height: 390 },
    ];
    for (const size of sizes) {
      await page.setViewportSize({ width: size.width, height: size.height });
      const commander = page.locator(".fc");
      await expectContained(commander);
      await expectContained(page.locator(".workspace-pane__body--files"));
      await expectContained(page.locator(".fc__fkeys"));
      await expectNoPageOverflow(page);
      const paneWidth = await page.locator(".workspace-pane__body--files").evaluate((el) => el.clientWidth);
      await expect(panels).toHaveCount(paneWidth <= 680 ? 1 : 2);
      await settle(page);
      await page.screenshot({ path: testInfo.outputPath(`dark-${size.name}.png`) });
      if (paneWidth <= 680) {
        await page.getByRole("navigation", { name: "Commander panels" }).getByRole("button", { name: "Right" }).click();
        await expect(panels.first().locator(".fcp__path")).toContainText("docs/*.*");
        await expectContained(panels.first());
        await expectNoPageOverflow(page);
        await settle(page);
        await page.screenshot({ path: testInfo.outputPath(`dark-${size.name}-right.png`) });
        await page.getByRole("navigation", { name: "Commander panels" }).getByRole("button", { name: "Left" }).click();
      }
    }

    // Quick View on a text file: the inactive panel becomes the preview.
    await page.setViewportSize({ width: 1440, height: 900 });
    await row(panels.nth(0), "README.md").click();
    await page.keyboard.press("F3");
    await expect(page.locator(".fcq__title-text")).toHaveText("Quick View: README.md");
    // Markdown opens rendered; Source switches to the highlighted editor.
    await expect(page.locator(".fcq__markdown").getByRole("heading", { name: "Getting started" })).toBeVisible();
    await page.locator(".fcq__modes").getByRole("button", { name: "Source" }).click();
    await expect(page.locator(".fcq__code .view-lines")).toContainText("Getting started");
    // Check Markdown highlighting independently of Monaco's generated token class names.
    const tokens = page.locator(".fcq__code .view-line span");
    await expect
      .poll(() =>
        tokens.evaluateAll((spans) => {
          const color = (text: string) => {
            const token = spans.find((span) => span.childElementCount === 0 && span.textContent?.includes(text));
            return token && getComputedStyle(token).color;
          };
          const heading = color("strideterm");
          const paragraph = color("multi-workspace");
          return !!heading && !!paragraph && heading !== paragraph;
        }),
      )
      .toBe(true);
    await expect(page.locator(".fcp")).toHaveCount(1);
    await expectContained(page.locator(".fcq"));
    await settle(page);
    await page.screenshot({ path: testInfo.outputPath("dark-quickview-desktop-1440x900.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    const switcher = page.getByRole("navigation", { name: "Commander panels" });
    await switcher.getByRole("button", { name: "View" }).click();
    await expect(page.locator(".fcq__code")).toContainText("Getting started");
    await expectContained(page.locator(".fcq"));
    await expectNoPageOverflow(page);
    await settle(page);
    await page.screenshot({ path: testInfo.outputPath("dark-quickview-phone-390x844.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.keyboard.press("Escape");
    await expect(page.locator(".fcq")).toHaveCount(0);

    // Quick search by typing: the cursor jumps to the matching row and the prefix shows over the status line.
    await row(left, "package.json").click();
    await page.keyboard.press("n");
    await expect(left.locator(".fcp__search")).toHaveText("Search: n");
    await expect(left.locator(".fcp__row--cursor .fcp__name")).toContainText("notes");
    await expectContained(left.locator(".fcp__search"));
    await page.keyboard.press("q");
    await expect(left.locator(".fcp__search")).toHaveText("Search: n");
    await settle(page);
    await page.screenshot({ path: testInfo.outputPath("dark-search-desktop-1440x900.png") });
    await page.keyboard.press("Escape");
    await expect(left.locator(".fcp__search")).toHaveCount(0);

    // Marking advances the cursor. F8 must still target the mark and focus the safe choice.
    await page.keyboard.press("F8");
    const deletion = page.getByRole("alertdialog", { name: "Confirm deletion" });
    await expect(deletion.locator("strong")).toHaveText("package.json");
    await expect(deletion.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(deletion).toHaveCount(0);
    await expect(page.locator(".fc")).toBeFocused();

    // F5 copies the marked entries (package.json, marked earlier) into the other panel folder after a confirm.
    let copyBody: Record<string, string> | null = null;
    await page.route("**/api/file/copy", (route) => {
      copyBody = route.request().postDataJSON();
      return route.fulfill({ json: {} });
    });
    await page.keyboard.press("F5");
    await expect(page.locator(".confirm-dialog").getByRole("button", { name: "Copy", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => copyBody).toMatchObject({ fromPath: "package.json", toPath: "docs/package.json" });
    await expect(page.locator(".confirm-dialog")).toHaveCount(0);

    await row(left, "package.json").click();
    await page.keyboard.press("F2");
    const rename = page.getByRole("dialog", { name: "Rename" });
    await expect(rename.getByRole("textbox")).toHaveValue("package.json");
    await expect(rename.getByRole("textbox")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(rename).toHaveCount(0);
    await expect(page.locator(".fc")).toBeFocused();

    let moved: Record<string, string> | null = null;
    await page.route("**/api/file/move", (route) => {
      moved = route.request().postDataJSON();
      return route.fulfill({ json: {} });
    });
    await page.keyboard.press("F6");
    await expect(page.locator(".confirm-dialog").getByRole("button", { name: "Move", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => moved).toMatchObject({ fromPath: "package.json", toPath: "docs/package.json" });
    await expect(page.locator(".fc")).toBeFocused();

    let created: Record<string, string> | null = null;
    await page.route("**/api/file/create-dir", (route) => {
      created = route.request().postDataJSON();
      return route.fulfill({ json: {} });
    });
    // Hold the browser layout's folder sync so F7 has to use the active panel's path.
    let finishFolderSync!: () => void;
    const folderSync = new Promise<void>((resolve) => {
      finishFolderSync = resolve;
    });
    let syncing = false;
    await page.route("**/api/file/list", async (route) => {
      if (route.request().postDataJSON()?.relativePath !== "docs") return route.fallback();
      if (!syncing) {
        syncing = true;
        await folderSync;
      }
      if (!created) return route.fallback();
      return route.fulfill({
        json: { path: "docs", entries: [...TREE.docs, dir("docs/new-folder", "2026-10-28T09:14:00.000Z")] },
      });
    });
    try {
      await page.keyboard.press("Tab");
      await expect(right).toHaveClass(/fcp--active/);
      await expect.poll(() => syncing).toBe(true);
      await page.keyboard.press("F7");
      const create = page.getByRole("dialog", { name: "New Folder" });
      const name = create.getByRole("textbox");
      await expect(name).toBeFocused();
      await name.fill("new-folder");
      await name.press("Enter");
      await expect.poll(() => created).toMatchObject({ parentPath: "docs", name: "new-folder" });
      await expect(create).toHaveCount(0);
      await expect(page.locator(".fc")).toBeFocused();
      await expect(row(right, "[new-folder]")).toBeVisible();
    } finally {
      finishFolderSync();
    }
    await row(left, "package.json").click();

    // A drag targets the folder under the pointer. Existing names require a choice.
    await page.route("**/api/file/list", (route) => {
      const path = route.request().postDataJSON()?.relativePath || "";
      const entries =
        path === "docs/images" ? [file("docs/images/package.json", 10, "2026-10-28T09:14:00.000Z")] : TREE[path] || [];
      return route.fulfill({ json: { path, entries } });
    });
    await row(left, "package.json").dragTo(row(right, "[images]"));
    const conflicts = page.getByRole("dialog", { name: "Existing files" });
    await expect(conflicts).toContainText("docs/images");
    await expect(conflicts.getByRole("button", { name: "Copy 1" })).toBeFocused();
    await expectContained(conflicts);
    const action = conflicts.getByRole("button", { name: "Action for package.json" });
    await expect(action).toHaveText("Keep both");
    await action.click();
    await conflicts.getByRole("option", { name: "Skip" }).click();
    await expect(conflicts.getByRole("button", { name: "Copy 0" })).toBeDisabled();
    await action.click();
    await conflicts.getByRole("option", { name: "Keep both" }).click();
    await conflicts.getByRole("button", { name: "Copy 1" }).click();
    await expect.poll(() => copyBody).toMatchObject({ fromPath: "package.json", toPath: "docs/images/package.json" });
    await expect(page.locator(".fc-progress")).toContainText("Done");

    let deleted = "";
    await page.route("**/api/file/delete", (route) => {
      deleted = route.request().postDataJSON().relativePath;
      return route.fulfill({ json: { ok: true } });
    });
    await row(left, "package.json").click();
    await page.keyboard.press("Insert");
    await row(left, "README.md").click({ button: "right" });
    await page
      .locator(".context-menu")
      .getByRole("button", { name: /Delete package.json/ })
      .click();
    await deletion.getByRole("button", { name: "Delete permanently" }).click();
    await expect.poll(() => deleted).toBe("package.json");
    await expect(deletion).toHaveCount(0);
    // The test listing is static. Clear the mock file's surviving mark.
    await page.getByRole("button", { name: "Clear selection", exact: true }).click();

    // Put the cursor at the first row so ArrowDown has a row to move to after returning.
    await page.locator(".fc").focus();
    await page.keyboard.press("Home");
    await expect(left.locator(".fcp__row--cursor")).toHaveCount(1);
    // Coming back to the Files tab puts the keyboard straight into the active panel.
    const cursorBefore = await left.locator(".fcp__row--cursor .fcp__name").textContent();
    await page.locator(".tab", { hasText: "Shell" }).first().click();
    await expect(page.locator(".fc")).toHaveCount(0);
    await filesTab.click();
    await expect(panels).toHaveCount(2);
    await expect(page.locator(".fc")).toBeFocused();
    await expect(left).toHaveClass(/fcp--active/);
    await expect(left.locator(".fcp__name", { hasText: "package.json" })).toBeVisible();
    await expect(left.locator(".fcp__row--cursor .fcp__name")).toHaveText(cursorBefore ?? "");
    await page.keyboard.press("ArrowDown");
    await expect(left.locator(".fcp__row--cursor .fcp__name")).not.toHaveText(cursorBefore ?? "");
    await page.keyboard.press("ArrowUp");
    await expect(left.locator(".fcp__row--cursor .fcp__name")).toHaveText(cursorBefore ?? "");

    // Light theme.
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    for (const size of sizes) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await expectContained(page.locator(".fc"));
      await expectNoPageOverflow(page);
      await settle(page);
      await page.screenshot({ path: testInfo.outputPath(`light-${size.name}.png`) });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await row(panels.nth(0), "README.md").click();
    await page.keyboard.press("F3");
    await page.locator(".fcq__modes").getByRole("button", { name: "Source" }).click();
    await expect(page.locator(".fcq__code .monaco-editor")).toBeVisible();
    await settle(page);
    await page.screenshot({ path: testInfo.outputPath("light-quickview-desktop-1440x900.png") });

    await page.keyboard.press("F3");
    await expect(page.locator(".fcq")).toHaveCount(0);

    // Edit from the context menu (and F4) opens the editor in the other panel and stays in the commander.
    await row(panels.nth(0), "README.md").click({ button: "right" });
    await page.locator(".context-menu").getByRole("button", { name: "Edit", exact: true }).click();
    await expect(page.getByRole("button", { name: "Commander layout" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".fce__title-text")).toContainText("Edit: README.md");
    await expect(page.locator(".fce .monaco-editor .view-lines")).toContainText("Getting started");
    await expect(page.locator(".fcp")).toHaveCount(1);
    await expectContained(page.locator(".fce"));
    await settle(page);
    await page.screenshot({ path: testInfo.outputPath("light-editor-desktop-1440x900.png") });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator(".fce")).toBeVisible();
    await expectContained(page.locator(".fce"));
    await expectNoPageOverflow(page);
    await settle(page);
    await page.screenshot({ path: testInfo.outputPath("dark-editor-phone-390x844.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator(".fce").getByRole("button", { name: "Close editor" }).click();
    await expect(page.locator(".fce")).toHaveCount(0);
    await expect(page.locator(".fcp")).toHaveCount(2);
    await page.keyboard.press("F4");
    await expect(page.locator(".fce__title-text")).toContainText("Edit: README.md");
    await page.keyboard.press("F4");
    await expect(page.locator(".fce")).toHaveCount(0);

    // The terminal opens inside the commander, in the other panel, and never becomes a tab.
    const tabCount = await page.locator(".tab").count();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("button", { name: "Open a terminal in this folder" }).first().click();
    await expect(page.locator(".fct")).toBeVisible();
    await expect(page.locator(".fcp")).toHaveCount(1);
    await expect(page.locator(".fct .workspace-pane__body--terminal")).toBeVisible();
    await expect(page.locator(".tab")).toHaveCount(tabCount);
    await expectContained(page.locator(".fct"));
    await expectNoPageOverflow(page);
    await settle(page);
    await page.screenshot({ path: testInfo.outputPath("dark-terminal-desktop-1440x900.png") });
    await page.getByRole("button", { name: "Open a terminal in this folder" }).first().click();
    await expect(page.locator(".fct").getByRole("tab")).toHaveCount(2);
    await expect(page.locator(".fct").getByRole("tab").last()).toHaveAttribute("aria-selected", "true");
    await page.locator(".fct").getByRole("tab").first().click();
    await expect(page.locator(".fct").getByRole("tab").first()).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".fct .workspace-pane__body--terminal")).toHaveCount(1);
    await page.setViewportSize({ width: 390, height: 844 });
    const terminalSwitcher = page.getByRole("navigation", { name: "Commander panels" });
    await terminalSwitcher.getByRole("button", { name: "Terminal" }).click();
    await expectContained(page.locator(".fct"));
    await expectNoPageOverflow(page);
    await expect(page.locator(".fct").getByRole("tab")).toHaveCount(2);
    await settle(page);
    await page.screenshot({ path: testInfo.outputPath("dark-terminal-phone-390x844.png") });
    await terminalSwitcher.getByRole("button", { name: "Left" }).click();
    await expect(page.locator(".fct")).toHaveCount(0);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.locator(".fct")).toBeVisible();
    await page.locator(".fcp").first().click();
    await page.keyboard.press("Control+o");
    await expect(page.locator(".fct")).toHaveCount(0);
    await expect(page.locator(".fcp")).toHaveCount(2);
    await page.keyboard.press("Control+o");
    await expect(page.locator(".fct")).toBeVisible();

    // The other layouts still come back and keep working.
    await page.getByRole("button", { name: "Browser layout" }).click();
    await expect(page.locator(".file-list")).toBeVisible();
    await page.getByRole("button", { name: "Commander layout" }).click();
    await expect(page.locator(".fc")).toBeVisible();
    assertNoErrors(page);
  } catch (error) {
    await page.screenshot({ path: testInfo.outputPath("failure.png") });
    throw error;
  } finally {
    await page.close();
    await mock.close();
  }
});

async function rootName(panel: Locator): Promise<string> {
  const text = (await panel.locator(".fcp__drive-btn").first().innerText()).trim();
  return text.replace(/^▣\s*/, "");
}

test("Copy Name copies only the clicked file or folder name", async ({ page }) => {
  const mock = await startMockServer({
    fixture: "workspace-grid",
    patchState: (payload) => {
      payload.appState.workspaceGrid = null;
    },
  });
  try {
    await page.route("**/api/file/list", (route) => {
      const path = route.request().postDataJSON()?.relativePath || "";
      return route.fulfill({ json: { path, entries: path === "src" ? TREE.src : TREE[""] } });
    });
    await page.route("**/api/file/git-status", (route) => route.fulfill({ json: { isRepo: false } }));
    const copied: string[] = [];
    await page.exposeFunction("recordCopy", (text: string) => copied.push(text));
    await page.addInitScript(() => {
      const { recordCopy } = window as Window & { recordCopy?: (_text: string) => Promise<void> };
      Object.defineProperty(navigator, "clipboard", { value: { writeText: recordCopy }, configurable: true });
    });
    await openApp(page, mock);
    await page.locator('.tab[data-view-id="files:panel-files"]').click();
    await page.getByRole("button", { name: "Commander layout" }).click();
    const left = page.locator(".fcp").first();
    await row(left, "[src]").click();
    await page.keyboard.press("Enter");
    const menu = page.locator(".context-menu");
    const copyName = menu.getByRole("button", { name: "Copy Name", exact: true });
    for (const [label, expected] of [
      ["App.vue", "App.vue"],
      ["[components]", "components"],
    ]) {
      await row(left, label).click({ button: "right" });
      await copyName.click();
      await expect(menu).toHaveCount(0);
      await expect(page.locator(".fm-toast")).toHaveText(`Copied: ${expected}`);
      expect(copied.at(-1)).toBe(expected);
    }
    await left.locator(".fcp__body").dispatchEvent("contextmenu", { bubbles: true });
    await expect(menu).toBeVisible();
    await expect(copyName).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async () => {
            throw new Error("Denied");
          },
        },
      });
      document.execCommand = () => false;
    });
    await row(left, "App.vue").click({ button: "right" });
    await copyName.click();
    await expect(page.locator(".fm-toast")).toHaveText("Could not copy name");
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("Files find shortcut selects the name filter in the tree, browser and active Commander panel", async ({
  page,
}) => {
  const mock = await startMockServer({
    fixture: "workspace-grid",
    patchState: (payload) => {
      payload.appState.workspaceGrid = null;
    },
  });
  try {
    await page.route("**/api/file/list", (route) => route.fulfill({ json: { path: "", entries: TREE[""] } }));
    await page.route("**/api/file/git-status", (route) => route.fulfill({ json: { isRepo: false } }));
    for (const endpoint of ["read", "preview"]) {
      await page.route("**/api/file/" + endpoint, (route) =>
        route.fulfill({ json: { kind: "text", content: README, mimeType: "text/plain" } }),
      );
    }
    await openApp(page, mock);
    await page.locator('.tab[data-view-id="files:panel-files"]').click();
    const filter = page.locator(".file-toolbar__search-input");
    const tree = page.getByRole("treeitem").filter({ hasText: "README.md" });
    await tree.focus();
    const rows = page.getByRole("treeitem");
    await page.keyboard.press("End");
    await expect(rows.last()).toBeFocused();
    await page.keyboard.press("Home");
    await expect(rows.first()).toBeFocused();
    await tree.focus();
    await page.keyboard.press("Control+Shift+f");
    await expect(filter).not.toBeFocused();
    await page.keyboard.press("Control+f");
    await expect(filter).toBeFocused();
    await filter.fill("read");
    await tree.focus();
    await page.keyboard.press("Meta+f");
    await expect(filter).toBeFocused();
    await page.keyboard.type("package");
    await expect(filter).toHaveValue("package");
    await expect(tree).toHaveCount(0);
    await filter.dispatchEvent("keydown", { key: "Escape", isComposing: true });
    await expect(filter).toBeFocused();
    await expect(filter).toHaveValue("package");
    await filter.press("Escape");
    await expect(filter).toHaveValue("");
    await expect(tree).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(tree).not.toBeFocused();
    await expect(page.locator('[role="treeitem"]:focus')).toHaveCount(1);

    await tree.click();
    const editor = page.locator(".file-preview .monaco-editor");
    await editor.locator(".view-line").first().click();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(editor.locator(".find-widget")).toBeVisible();
    await expect(filter).not.toBeFocused();
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Browser layout" }).click();
    await expect(page.locator(".file-list__loading")).toHaveCount(0);
    await page.locator(".file-list .fli__fname").filter({ hasText: "README.md" }).click();
    // Restoring this file's cursor in the preview must leave shortcuts with the list.
    await expect(editor).toBeVisible();
    await expect(page.locator(".workspace-pane__body--files")).toBeFocused();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(filter).toBeFocused();
    await filter.fill("nothing-matches");
    await filter.press("Escape");
    await expect(filter).toHaveValue("");
    await expect(page.locator(".workspace-pane__body--files")).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(page.locator(".file-list .fli--selected")).not.toContainText("README.md");
    const items = page.locator(".file-list .fli");
    await page.keyboard.press("End");
    await expect(items.last()).toHaveClass(/fli--selected/);
    await expect(items.last()).toBeInViewport();
    await page.keyboard.press("Home");
    await expect(items.first()).toHaveClass(/fli--selected/);
    await expect(items.first()).toBeInViewport();
    await page.getByRole("button", { name: "Commander layout" }).click();
    const panels = page.locator(".fcp");
    await row(panels.last(), "README.md").click();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(filter).toBeFocused();
    await filter.fill("readme");
    await expect(row(panels.last(), "package.json")).toHaveCount(0);
    await expect(row(panels.first(), "package.json")).toBeVisible();

    await filter.press("Escape");
    await expect(filter).toHaveValue("");
    await expect(page.locator(".fc")).toBeFocused();
    await expect(panels.last()).toHaveClass(/fcp--active/);
    await page.keyboard.press("ArrowUp");
    await expect(panels.last().locator(".fcp__row--cursor")).not.toContainText("README.md");
    await page.getByRole("button", { name: "Open a terminal in this folder" }).first().click();
    await page.locator(".fct .terminal-host").click();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator(".fct .term-search__input")).toBeFocused();
    await expect(filter).not.toBeFocused();
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});
