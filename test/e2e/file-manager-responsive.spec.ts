import { test, expect, type Locator } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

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

test("Files tabs, drafts, diff and dialogs survive phone and tablet rotations", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const longName = "VeryLongUnbrokenFileNameForResponsiveDialogTesting".repeat(2) + ".ts";
  const contents: Record<string, string> = {
    "package.json": '{ "name": "responsive-files" }\n',
    [longName]: "export const value = 1;\n",
    "src/nested.ts": "export const nested = true;\n",
  };
  const entry = (path: string) => ({
    name: path.split("/").pop(),
    relativePath: path,
    kind: "file",
    size: 104,
    modifiedAt: "2026-10-10T12:00:00.000Z",
    extension: path.endsWith(".json") ? ".json" : ".ts",
    isHidden: false,
  });
  const mock = await startMockServer({
    fixture: "workspace-grid",
    patchState: (payload) => {
      payload.appState.workspaceGrid = null;
    },
  });
  try {
    await page.route("**/api/file/list", (route) => {
      const path = route.request().postDataJSON()?.relativePath || "";
      return route.fulfill({
        json: {
          path,
          entries: path
            ? [entry("src/nested.ts")]
            : [
                { name: "src", relativePath: "src", kind: "directory", isHidden: false },
                entry("package.json"),
                entry(longName),
              ],
        },
      });
    });
    await page.route("**/api/file/git-status", (route) =>
      route.fulfill({
        json: { isRepo: true, root: "C:/temp/test", entries: { [longName]: { status: "modified" } }, directories: {} },
      }),
    );
    await page.route("**/api/file/git-refs", (route) =>
      route.fulfill({ json: { isRepo: true, branches: ["main"], tags: [], commits: [], currentBranch: "main" } }),
    );
    await page.route("**/api/file/git-diff", (route) =>
      route.fulfill({
        json: {
          ok: true,
          language: "typescript",
          leftLabel: "HEAD",
          rightLabel: "Working Tree",
          leftContent: "export const value = 0;\n",
          rightContent: contents[longName],
          leftMissing: false,
          rightMissing: false,
          source: "head",
          revision: "HEAD",
        },
      }),
    );
    for (const endpoint of ["read", "preview"]) {
      await page.route("**/api/file/" + endpoint, (route) =>
        route.fulfill({
          json: {
            kind: "text",
            content: contents[route.request().postDataJSON().relativePath] || "",
            mimeType: "text/plain",
          },
        }),
      );
    }
    await openApp(page, mock);
    // Select Files through the UI so a terminal restored at startup cannot
    // leave the test waiting for a tree in an inactive tab.
    await page.locator('.tab[data-view-id="files:panel-files"]').click();
    const treeFile = (name: string) => page.locator(".tree-node__label").filter({ hasText: name });
    const explorer = page.getByRole("button", { name: "Explorer", exact: true });
    await expect(treeFile("package.json")).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(explorer).toHaveAttribute("aria-pressed", "true");
    await treeFile("package.json").click();
    await explorer.click();
    await treeFile(longName).click();
    const tabs = page.locator(".file-manager__editor-tab");
    const longTab = tabs.filter({ hasText: longName });
    const packageTab = tabs.filter({ hasText: "package.json" });
    await expect(tabs).toHaveCount(2);
    const editor = page.locator(".file-preview .monaco-editor");
    await expect(editor.locator(".view-lines")).toContainText("export const value");
    await editor.locator(".view-line").first().click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("// retained draft");
    await expect(page.getByRole("button", { name: "Discard changes", exact: true })).toBeVisible();

    const sizes = [
      { name: "phone-portrait", width: 390, height: 844 },
      { name: "phone-landscape", width: 844, height: 390 },
      { name: "tablet-portrait", width: 768, height: 1024 },
      { name: "tablet-landscape", width: 1024, height: 768 },
    ];
    for (const size of sizes) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await expect(editor.locator(".view-lines")).toContainText("retained draft");
      await expectContained(page.locator(".workspace-pane__body--files"));
      await expectContained(page.locator(".file-preview__header"));
      if (size.width < 680) {
        await explorer.click();
        await expectContained(page.locator(".file-manager__tree"));
        await page.screenshot({ path: testInfo.outputPath(size.name + "-tree.png") });
        await treeFile(longName).click();
        await expect(editor).toBeVisible();
      }
      await packageTab.click();
      await expect(editor.locator(".view-lines")).toContainText("responsive-files");
      await longTab.click();
      await expect(editor.locator(".view-lines")).toContainText("retained draft");
      await page.screenshot({ path: testInfo.outputPath(size.name + "-editor.png") });

      await page.getByRole("button", { name: "Diff", exact: true }).click();
      const diff = page.locator(".fm-diff-inline");
      await expect(diff.locator(".monaco-editor .view-lines").last()).toContainText("export const value");
      await expect(diff.locator(".mdp__nav-counter")).toContainText("1 / 1");
      await expectContained(diff);
      expect((await diff.locator(".mdp__body").boundingBox())!.height).toBeGreaterThanOrEqual(80);
      await page.screenshot({ path: testInfo.outputPath(size.name + "-diff.png") });
      await packageTab.click();
      await expect(diff).toHaveCount(0);
      await longTab.click();
      await expect(diff).toBeVisible();
      await page.getByRole("button", { name: "← Back to file" }).click();
      await expect(editor.locator(".view-lines")).toContainText("retained draft");

      if (size.width < 680) {
        await expect(page.locator(".file-toolbar")).toBeHidden();
        await explorer.click();
      }
      await page.getByRole("button", { name: "+ File", exact: true }).click();
      await expectContained(page.locator(".fm-dialog"));
      await page.screenshot({ path: testInfo.outputPath(size.name + "-create.png") });
      await page.locator(".fm-dialog").getByRole("button", { name: "Cancel", exact: true }).click();
      if (size.width < 680) await page.locator(".file-manager__mobile-views").getByText("Editor").click();
      await page.getByRole("button", { name: "Close all", exact: true }).click();
      await expect(page.getByText("Close all files?", { exact: true })).toBeVisible();
      await expectContained(page.locator(".confirm-dialog"));
      await expect(page.locator(".confirm-dialog").getByRole("button", { name: "Cancel" })).toBeFocused();
      await expectContained(page.getByRole("button", { name: "Discard and close", exact: true }));
      await page.screenshot({ path: testInfo.outputPath(size.name + "-confirm.png") });
      await page.keyboard.press("Enter");
      await expect(page.locator(".confirm-dialog")).toHaveCount(0);
      await expect(tabs).toHaveCount(2);
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Column selection", exact: true }).click();
    await expect(page.getByRole("button", { name: "Column selection", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await explorer.click();
    const moreActions = page.getByRole("button", { name: "More file actions" });
    await expect(moreActions).toHaveAttribute("title", "Show more file actions");
    await moreActions.click();
    await expect(moreActions).toHaveAttribute("aria-expanded", "true");
    const hiddenToggle = page.getByRole("button", { name: "Toggle hidden files" });
    await expect(hiddenToggle).toHaveAttribute("aria-pressed", "false");
    await hiddenToggle.click();
    await expect(hiddenToggle).toHaveAttribute("aria-pressed", "true");
    await hiddenToggle.click();
    await expect(hiddenToggle).toHaveAttribute("aria-pressed", "false");
    await page.getByRole("button", { name: "Browser layout" }).click();
    const views = page.getByRole("navigation", { name: "Files views" });
    await views.getByRole("button", { name: "Files", exact: true }).click();
    await page.getByRole("button", { name: "More file actions" }).click();
    await expect(page.getByRole("button", { name: /Switch to (grid|list) view/ })).toBeVisible();
    await expectContained(page.locator(".file-list"));
    await page.screenshot({ path: testInfo.outputPath("phone-browser-list.png") });
    await page.locator(".fli--list").filter({ hasText: longName }).click();
    await expect(editor.locator(".view-lines")).toContainText("retained draft");
    await views.getByRole("button", { name: "Files", exact: true }).click();
    await page.locator(".fli--list").filter({ hasText: longName }).click();
    await expect(editor).toBeVisible();
    await expect(page.locator(".file-toolbar")).toBeHidden();
    await page.screenshot({ path: testInfo.outputPath("phone-browser-preview.png") });
    await views.getByRole("button", { name: "Folders", exact: true }).click();
    await expect(treeFile("package.json")).toHaveCount(0);
    await treeFile("src").click();
    await expect(page.locator(".fli--list").filter({ hasText: "nested.ts" })).toBeVisible();
    await views.getByRole("button", { name: "Folders", exact: true }).click();
    await treeFile("src").click();
    await expect(page.locator(".file-list")).toBeVisible();
    assertNoErrors(page);
  } catch (error) {
    await page.screenshot({ path: testInfo.outputPath("failure.png") });
    throw error;
  } finally {
    await page.close();
    await mock.close();
  }
});

test("Files list keeps a visible name column in narrow containers", async ({ page }) => {
  const mock = await startMockServer({
    fixture: "workspace-grid",
    patchState: (payload) => {
      payload.workspace.workspace.activeViewId = "files:panel-files";
      payload.workspace.workspace.activePanelId = "panel-files";
      payload.appState.workspaces.find((workspace: { id: string }) => workspace.id === "ws-pr").activeViewId =
        "files:panel-files";
    },
  });
  try {
    await page.route("**/api/file/list", (route) =>
      route.fulfill({
        json: {
          path: "",
          entries: [
            {
              name: "Review.txt",
              relativePath: "Review.txt",
              kind: "file",
              size: 104,
              modifiedAt: "2026-10-10T12:00:00.000Z",
              extension: ".txt",
              isHidden: false,
            },
          ],
        },
      }),
    );
    await openApp(page, mock);
    await page.getByRole("button", { name: "Browser layout" }).click();

    const list = page.locator(".file-list");
    const row = page.locator(".fli--list");
    await expect(list).toBeVisible();
    await expect(row).toBeVisible();

    for (const width of [320, 360]) {
      const layout = await list.evaluate((element, containerWidth) => {
        const el = element as HTMLElement;
        el.style.width = `${containerWidth}px`;
        const rowEl = el.querySelector<HTMLElement>(".fli--list")!;
        const name = rowEl.querySelector<HTMLElement>(".fli__col--name")!;
        const filename = rowEl.querySelector<HTMLElement>(".fli__fname")!;
        return {
          containerWidth: el.clientWidth,
          nameWidth: name.getBoundingClientRect().width,
          filenameWidth: filename.getBoundingClientRect().width,
          typeDisplay: getComputedStyle(rowEl.querySelector<HTMLElement>(".fli__col--type")!).display,
          gridColumns: getComputedStyle(rowEl).gridTemplateColumns,
          filename: filename.textContent,
        };
      }, width);

      expect(layout.containerWidth).toBe(width);
      expect(layout.nameWidth).toBeGreaterThanOrEqual(96);
      expect(layout.filenameWidth).toBeGreaterThan(0);
      expect(layout.typeDisplay).toBe("none");
      expect(layout.gridColumns.split(" ")).toHaveLength(2);
      expect(layout.filename).toBe("Review.txt");
    }

    const wideLayout = await list.evaluate((element) => {
      const el = element as HTMLElement;
      el.style.width = "700px";
      const headerType = el.querySelector<HTMLElement>(".file-list__header .file-list__col--type")!;
      const rowType = el.querySelector<HTMLElement>(".fli__col--type")!;
      return {
        headerTypeWidth: headerType.getBoundingClientRect().width,
        rowTypeWidth: rowType.getBoundingClientRect().width,
        typeDisplay: getComputedStyle(rowType).display,
      };
    });
    expect(wideLayout.typeDisplay).not.toBe("none");
    expect(wideLayout.headerTypeWidth).toBe(90);
    expect(wideLayout.rowTypeWidth).toBe(90);
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test.describe("Mobile editor keyboard", () => {
  test.use({ hasTouch: true, isMobile: true });
  const name = "README.md";
  const content = "A paragraph of text.\n".repeat(80) + "Last line";
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeEach(async ({ page }) => {
    mock = await startMockServer({
      fixture: "workspace-grid",
      patchState: (payload) => {
        payload.appState.workspaceGrid = null;
      },
    });
    await page.route("**/api/file/list", (route) =>
      route.fulfill({
        json: {
          path: "",
          entries: [
            {
              name,
              relativePath: name,
              kind: "file",
              size: content.length,
              modifiedAt: "2026-10-10T12:00:00Z",
              extension: ".md",
              isHidden: false,
            },
          ],
        },
      }),
    );
    await page.route("**/api/file/git-status", (route) =>
      route.fulfill({ json: { isRepo: false, entries: {}, directories: {} } }),
    );
    for (const endpoint of ["read", "preview"]) {
      await page.route("**/api/file/" + endpoint, (route) =>
        route.fulfill({ json: { kind: "text", content, mimeType: "text/plain" } }),
      );
    }
  });
  test.afterEach(async ({ page }) => {
    await page.close();
    await mock?.close();
  });

  test("a phone can save a project file, upload into a chosen folder and edit .gitignore by touch", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      window.StridetermHost = {
        postMessage(raw) {
          const message = JSON.parse(raw);
          if (message.type === "workspace-file-capabilities") {
            window.dispatchEvent(
              new CustomEvent("strideterm:workspace-file-capabilities", {
                detail: { save: true, upload: true, streamSave: true },
              }),
            );
          } else if (message.type === "workspace-file-save") {
            const { requestId, offset, data, name } = message;
            sessionStorage.setItem("saved-file", name + " " + atob(data));
            window.dispatchEvent(
              new CustomEvent("strideterm:workspace-file-save-result", { detail: { requestId, offset, status: "ok" } }),
            );
          }
        },
      };
    });
    const file = { name, relativePath: name, kind: "file", extension: ".md", size: 5, isHidden: false };
    const folder = { name: "docs", relativePath: "docs", kind: "directory", isHidden: false };
    await page.route("**/api/file/list", (route) => route.fulfill({ json: { path: "", entries: [file, folder] } }));
    await page.route("**/api/file/git-status", (route) =>
      route.fulfill({ json: { isRepo: true, entries: {}, directories: {} } }),
    );
    await page.route("**/api/file/read-chunk", (route) =>
      route.fulfill({ json: { data: "aGVsbG8=", size: 5, eof: true } }),
    );
    await page.route("**/api/file/git-ignore", (route) => route.fulfill({ json: { ok: true, added: true } }));
    const uploads: Record<string, unknown>[] = [];
    await page.route("**/api/file/upload", (route) => {
      uploads.push(route.request().postDataJSON());
      return route.fulfill({ json: { transferId: "upload-1" } });
    });
    await page.setViewportSize({ width: 375, height: 760 });
    await openApp(page, mock);
    await page.locator(".mobile-tab-picker__trigger").tap();
    await page.locator(".mobile-tab-picker__item", { hasText: "Files" }).first().tap();
    const actions = page.getByRole("button", { name: "Actions for README.md" });
    await actions.tap();
    await page.getByRole("button", { name: "Save to phone…" }).tap();
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem("saved-file"))).toBe("README.md hello");
    await actions.tap();
    const ignore = page.waitForRequest("**/api/file/git-ignore");
    await page.getByRole("button", { name: "Add to .gitignore" }).tap();
    expect((await ignore).postDataJSON()).toMatchObject({ relativePath: name, isDirectory: false });
    await page.getByRole("button", { name: "Actions for docs" }).tap();
    const picker = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Upload files here…" }).tap();
    await (await picker).setFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
    await expect.poll(() => uploads.map((row) => row.action)).toEqual(["begin", "chunk", "finish"]);
    expect(uploads[0]).toMatchObject({ name: "notes.txt", parentPath: "docs", size: 5 });
    expect(uploads[1]).toMatchObject({ data: "aGVsbG8=", offset: 0 });
    assertNoErrors(page);
  });

  test("a phone can add a folder inside the directory selected in Files", async ({ page }) => {
    await page.addInitScript(() => {
      window.StridetermHost = { postMessage() {} };
    });
    const folder = (relativePath: string) => ({
      name: relativePath.split("/").pop(),
      relativePath,
      kind: "directory",
      isHidden: false,
    });
    const children: ReturnType<typeof folder>[] = [];
    await page.route("**/api/file/list", (route) => {
      const path = route.request().postDataJSON().relativePath;
      return route.fulfill({ json: { path, entries: path === "" ? [folder("docs")] : children } });
    });
    await page.route("**/api/file/create-dir", (route) => {
      const { parentPath, name } = route.request().postDataJSON();
      const entry = folder(`${parentPath}/${name}`);
      children.push(entry);
      return route.fulfill({ json: { entry } });
    });
    await page.setViewportSize({ width: 375, height: 760 });
    await openApp(page, mock);
    await page.locator(".mobile-tab-picker__trigger").tap();
    await page.locator(".mobile-tab-picker__item", { hasText: "Files" }).first().tap();
    await page.getByRole("treeitem").filter({ hasText: "docs" }).tap();
    await expect(page.getByRole("treeitem").first()).toHaveAttribute("aria-expanded", "true");
    await page.getByRole("button", { name: "+ Folder", exact: true }).tap();
    const dialog = page.getByRole("dialog", { name: "New Folder" });
    await dialog.getByRole("textbox").fill("Nová složka");
    await dialog.getByRole("button", { name: "Create", exact: true }).tap();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("treeitem").filter({ hasText: "Nová složka" })).toBeVisible();
    expect(children).toEqual([folder("docs/Nová složka")]);
    assertNoErrors(page);
  });

  test("Commander gives the file room before and after the mobile keyboard opens", async ({ page }) => {
    await openApp(page, mock);
    await page.locator('.tab[data-view-id="files:panel-files"]').click();
    await page.getByRole("button", { name: "Commander layout" }).click();
    const toolbar = page.locator(".file-toolbar");
    const actions = page.locator(".fc__fkeys");
    await expect(actions.locator(".fc__fkey-num").first()).toBeVisible();
    await expect(actions.getByTitle(/Quick View .*F3/)).toBeVisible();
    for (const width of [320, 375]) {
      await page.setViewportSize({ width, height: 738 });
      await expect(actions.locator(".fc__fkey-num:visible")).toHaveCount(0);
      await expect(actions.getByTitle("Preview file")).toBeVisible();
      const titles = await page
        .locator(".file-toolbar [title], .fc__fkeys [title], .fcp [title]")
        .evaluateAll((elements) => elements.map((element) => element.getAttribute("title")).join(" "));
      expect(titles).not.toMatch(/\bF[1-9]\b/);
      await expectContained(toolbar);
      await expect.poll(async () => (await toolbar.boundingBox())!.height).toBeLessThan(60);
    }
    await page.locator(".fcp__row").filter({ hasText: name }).first().tap();
    await actions.getByRole("button", { name: "View", exact: true }).tap();
    await expect(page.locator(".fcq__markdown")).toBeVisible();
    await expect(toolbar).toBeHidden();
    await expect(actions).toBeHidden();
    await page.getByRole("button", { name: "Close Quick View" }).tap();
    await actions.getByRole("button", { name: "Edit", exact: true }).tap();
    const editor = page.locator(".fce .monaco-editor");
    await expect(editor).toBeVisible();
    await expect(toolbar).toBeHidden();
    await expect(actions).toBeHidden();
    await expect(page.locator(".fce").getByText(name).filter({ visible: true })).toHaveCount(1);
    await expect.poll(async () => (await editor.boundingBox())!.height).toBeGreaterThan(500);
    await page.getByRole("button", { name: "Show keyboard" }).tap();
    await expect.poll(() => editor.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await page.setViewportSize({ width: 375, height: 344 });
    await expect(actions).toBeHidden();
    await expect(() => expectContained(editor)).toPass({ timeout: 5000 });
    await expect.poll(async () => (await editor.boundingBox())!.height).toBeGreaterThan(200);
    await page.locator(".mobile-keyboard-btn").tap();
    await page.setViewportSize({ width: 375, height: 738 });
    await expect(actions).toBeHidden();
    const panels = page.getByRole("navigation", { name: "Commander panels" });
    await panels.getByRole("button", { name: "Left" }).tap();
    await expect(toolbar).toBeVisible();
    await panels.getByRole("button", { name: "Edit" }).tap();
    await expect(toolbar).toBeHidden();
    await expect(editor).toBeVisible();
    await page.getByRole("button", { name: "Close editor" }).tap();
    await expect(actions).toBeVisible();
    await expect(toolbar).toBeVisible();
    assertNoErrors(page);
  });

  test("the toolbar focuses the file and keeps the last line above the native keyboard", async ({ page }, testInfo) => {
    await page.addInitScript(() => {
      window.StridetermViewport = { postMessage() {} };
    });
    let saved = "";
    await page.route("**/api/file/write", (route) => {
      saved = route.request().postDataJSON().content;
      return route.fulfill({ json: {} });
    });
    await openApp(page, mock);
    await page.locator('.tab[data-view-id="files:panel-files"]').click();
    await page.setViewportSize({ width: 375, height: 738 });
    await page.locator(".tree-node__label").filter({ hasText: name }).tap();
    const editor = page.locator(".file-preview .monaco-editor");
    await expect(editor).toBeVisible();
    const toggle = page.locator(".mobile-keyboard-btn");
    await toggle.tap();
    await expect.poll(() => editor.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    for (let i = 0; i < 8; i++) await page.keyboard.press("PageDown");
    await page.keyboard.press("End");
    await expect(editor.locator(".view-lines")).toContainText("Last line");
    await page.keyboard.type(" typed");
    await page.evaluate(() => window.__stridetermViewport!.update({ width: 375, height: 738, bottom: 394 }));
    await expect(toggle).toHaveAccessibleName("Hide keyboard");
    await expect(page.locator(".file-toolbar")).toBeHidden();
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
    await expect.poll(async () => (await editor.boundingBox())!.height).toBeGreaterThan(200);
    await expect
      .poll(async () => {
        const rect = await editor.boundingBox();
        return rect!.y + rect!.height;
      })
      .toBeLessThanOrEqual(344);
    await expect(editor.locator(".view-lines")).toContainText("Last line typed");
    await page.screenshot({ path: testInfo.outputPath("typing.png") });
    await toggle.tap();
    await expect.poll(() => editor.evaluate((el) => el.contains(document.activeElement))).toBe(false);
    await page.evaluate(() => window.__stridetermViewport!.update({ width: 375, height: 738, bottom: 0 }));
    await expect(toggle).toHaveAccessibleName("Show keyboard");
    await expect(page.locator(".file-toolbar")).toBeHidden();
    await toggle.tap();
    await page.keyboard.type(" again");
    await expect(editor.locator(".view-lines")).toContainText("typed again");
    await page.setViewportSize({ width: 844, height: 390 });
    await page.evaluate(() => window.__stridetermViewport!.update({ width: 844, height: 390, bottom: 0 }));
    await toggle.tap();
    await page.evaluate(() => window.__stridetermViewport!.update({ width: 844, height: 390, bottom: 224 }));
    await expect(page.locator(".file-toolbar")).toBeHidden();
    await expect.poll(async () => (await editor.boundingBox())!.height).toBeGreaterThan(60);
    await expect
      .poll(async () => {
        const rect = await editor.boundingBox();
        return rect!.y + rect!.height;
      })
      .toBeLessThanOrEqual(166);
    await page.getByRole("button", { name: "Save", exact: true }).tap();
    await expect.poll(() => saved).toBe(content + " typed again");
    await page.evaluate(() => window.__stridetermViewport!.update({ width: 844, height: 390, bottom: 0 }));
    const filter = page.locator(".file-toolbar__search-input");
    await filter.tap();
    await page.evaluate(() => window.__stridetermViewport!.update({ width: 844, height: 390, bottom: 224 }));
    await toggle.tap();
    await expect(filter).not.toBeFocused();
    await page.evaluate(() => window.__stridetermViewport!.update({ width: 844, height: 390, bottom: 0 }));
    await toggle.tap();
    await expect(filter).toBeFocused();
    assertNoErrors(page);
  });
});
