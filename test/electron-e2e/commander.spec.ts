import path from "node:path";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { assertNoRendererErrors, closeApp, launchApp } from "./helpers.js";

// eslint-disable-next-line no-empty-pattern -- Playwright requires destructuring the fixtures argument
test("Commander menu, F7, file uploads in both layouts and a separate window", async ({}, testInfo) => {
  const folder = testInfo.outputPath("workspace");
  await mkdir(folder, { recursive: true });
  const photo = "00 #photo.png";
  const original = path.join(folder, photo);
  await copyFile(path.resolve("docs/images/screenshot-workspace.png"), original);
  const launched = await launchApp("seeded", {
    patchState(state) {
      (state.workspaces as { cwd: string }[])[0].cwd = folder;
    },
  });
  const { app, page } = launched;
  try {
    const actions = page.locator('[data-role="tab-actions"]');
    await expect(actions.getByRole("button", { name: "Open Commander", exact: true })).toBeVisible();
    for (const selector of [".sidebar__head", ".terminal-toolbar__actions"]) {
      const centers = await page.locator(selector).evaluate((row) =>
        Array.from(row.children)
          .filter((el) => el.getClientRects().length)
          .map((el) => {
            const rect = el.getBoundingClientRect();
            return rect.y + rect.height / 2;
          }),
      );
      expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(2);
    }
    async function menuClick(label: string) {
      await app.evaluate(({ Menu }, label) => {
        const file = Menu.getApplicationMenu()?.items.find((item) => item.label === "File")?.submenu;
        const commander = file?.items.find((item) => item.label === "Commander")?.submenu;
        const item = [...(file?.items ?? []), ...(commander?.items ?? [])].find((item) => item.label === label);
        if (!item) throw new Error(`Missing menu action: ${label}`);
        item.click();
      }, label);
    }
    await menuClick("Open Commander");
    await expect(page.locator(".fcp")).toHaveCount(2);
    await expect(page.locator(".fcp--active .fcp__row--cursor")).toContainText("00 #photo");
    async function checkF7(name: string, key = "F7") {
      await page.keyboard.press(key);
      const folderDialog = page.getByRole("dialog", { name: "New Folder" });
      await expect(folderDialog).toBeVisible();
      await page.keyboard.type(name);
      await page.keyboard.press("Enter");
      await expect(folderDialog).toHaveCount(0);
      await expect.poll(async () => (await stat(path.join(folder, name))).isDirectory()).toBe(true);
    }
    await page.keyboard.press("F7");
    await expect(page.getByRole("dialog", { name: "New Folder" })).toBeVisible();
    await page.keyboard.press("Escape");
    async function sendFunctionKey(keyCode: string) {
      await app.evaluate(({ BrowserWindow }, keyCode) => {
        const win = BrowserWindow.getAllWindows().find((w) => w.isVisible())!;
        win.focus();
        for (const type of ["keyDown", "keyUp"] as const) win.webContents.sendInputEvent({ type, keyCode });
      }, keyCode);
    }
    await page.locator('.file-toolbar button[title^="Refresh both"]').focus();
    await sendFunctionKey("F3");
    await expect(page.locator(".fcq__image")).toBeVisible();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+y" : "Control+Shift+y");
    await expect(page.locator(".fcq")).toHaveCount(0);
    await sendFunctionKey("F4");
    await expect(page.getByLabel("Annotation canvas")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByLabel("Annotation canvas")).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+Shift+e");
    await expect(page.getByLabel("Annotation canvas")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByLabel("Annotation canvas")).toHaveCount(0);
    for (const pass of ["cold", "repeat"]) {
      const elapsed = await page.evaluate(async () => {
        const panel = document.querySelector<HTMLElement>(".fc")!;
        const start = performance.now();
        panel.dispatchEvent(new KeyboardEvent("keydown", { key: "F3", bubbles: true, cancelable: true }));
        const image = await new Promise<HTMLImageElement>((resolve, reject) => {
          const timer = setTimeout(() => {
            observer.disconnect();
            reject(new Error("No preview image"));
          }, 10000);
          const observer = new MutationObserver(() => {
            const img = document.querySelector<HTMLImageElement>(".fcq__image");
            if (img) {
              observer.disconnect();
              clearTimeout(timer);
              resolve(img);
            }
          });
          observer.observe(panel, { subtree: true, childList: true });
        });
        await image.decode();
        return Math.round(performance.now() - start);
      });
      console.log("F3 PNG decode", pass, elapsed, "ms");
      await page.keyboard.press("F3");
      await expect(page.locator(".fcq")).toHaveCount(0);
    }
    await page.keyboard.press("F4");
    const canvas = page.getByLabel("Annotation canvas");
    await expect(canvas).toBeVisible();
    // Wait for the loaded bitmap to lay out before measuring the drawing surface.
    await canvas.hover();
    const box = (await canvas.boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.15, box.y + box.height * 0.15);
    await page.mouse.down();
    await expect(canvas).toBeFocused();
    await page.mouse.move(box.x + box.width * 0.65, box.y + box.height * 0.65, { steps: 5 });
    await page.mouse.up();
    await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeEnabled();
    // Exercise PNG clipboard export without replacing the user's real clipboard.
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          write: async (items: ClipboardItem[]) => {
            const blob = await items[0].getType("image/png");
            document.body.dataset.clipboardPng = String(blob.size);
          },
        },
      });
    });
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.getByRole("button", { name: "Redo", exact: true })).toBeEnabled();
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await page.keyboard.press("t");
    await page.getByPlaceholder("Type text, then click the image").fill("Review");
    await canvas.click({ position: { x: 50, y: 55 } });
    await page.keyboard.press("ControlOrMeta+c");
    await expect(page.locator("body")).toHaveAttribute("data-clipboard-png", /^[1-9]/);
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByText("Saved 00 #photo-marked.png", { exact: true })).toBeVisible();
    const saved = await readFile(path.join(folder, "00 #photo-marked.png"));
    const before = await readFile(original);
    expect(saved.subarray(16, 24)).toEqual(before.subarray(16, 24));
    expect(saved.equals(before)).toBe(false);
    await page.keyboard.press("F4");
    await expect(canvas).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+a");
    await expect(page.locator(".fcp--active .fcp__row--marked")).toHaveCount(2);
    await page.keyboard.press("ControlOrMeta+Shift+a");
    await expect(page.locator(".fcp--active .fcp__row--marked")).toHaveCount(0);
    await page.keyboard.press("Shift+F6");
    const rename = page.getByRole("dialog", { name: "Rename" });
    await expect(rename).toBeVisible();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Shift+F4");
    const create = page.getByRole("dialog", { name: "New File" });
    await expect(create).toBeVisible();
    await page.keyboard.press("Escape");
    await menuClick(process.platform === "darwin" ? "New Folder · ⇧⌘N / ⇧⌘K  (F7)" : "New Folder · Ctrl+Shift+K  (F7)");
    const dialog = page.getByRole("dialog", { name: "New Folder" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    async function checkUpload(layout: string, selector: string) {
      const picked = layout + "-picked.txt";
      const chooser = page.waitForEvent("filechooser");
      await page.getByRole("button", { name: "Upload", exact: true }).click();
      await (await chooser).setFiles({ name: picked, mimeType: "text/plain", buffer: Buffer.from("picked") });
      await expect(page.locator(selector).first()).toContainText(picked);
      await expect.poll(() => readFile(path.join(folder, picked), "utf8")).toBe("picked");
      // The listing can show the file while refresh() is still finishing.
      // During that window the browser pane rejects another drop as busy.
      await expect(page.getByRole("button", { name: "Upload", exact: true })).toBeEnabled();
      const dropped = layout + "-dropped.txt";
      await page
        .locator(selector)
        .first()
        .evaluate((element, name) => {
          const dataTransfer = new DataTransfer();
          dataTransfer.items.add(new File(["dropped"], name));
          for (const type of ["dragover", "drop"])
            element.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
        }, dropped);
      await expect(page.locator(selector).first()).toContainText(dropped);
      await expect.poll(() => readFile(path.join(folder, dropped), "utf8")).toBe("dropped");
    }
    await checkUpload("commander", ".fcp__body");
    await page.getByRole("button", { name: "Browser layout" }).click();
    await checkUpload("browser", ".file-list");
    await page.getByRole("button", { name: "Open Commander", exact: true }).click();
    await expect(page.locator(".fcp")).toHaveCount(2);
    await checkF7("created-with-f7");
    await page.locator(".file-toolbar__search-input").focus();
    await checkF7("from-filter");
    await checkF7("without-function-keys", "ControlOrMeta+Shift+k");
    await page.locator(".fc__fkey").filter({ hasText: "F7" }).click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await page.locator('.file-toolbar button[title^="Refresh both"]').click();
    await expect(page.locator(".fc__fkey").filter({ hasText: "F7" })).toBeEnabled();
    await checkF7("after-refresh");
    await expect(page.locator(".fc")).toBeFocused();
    await mkdir(path.join(folder, "..", "sibling"));
    await app.evaluate(({ dialog }) => {
      const original = dialog.showMessageBox;
      dialog.showMessageBox = (async () => {
        dialog.showMessageBox = original;
        return { response: 1, checkboxChecked: true };
      }) as typeof original;
    });
    await page.keyboard.press("Backspace");
    await expect(page.locator(".fcp--active .fcp__body")).toContainText("sibling");
    await expect(page.locator(".fcp:not(.fcp--active) .fcp__body")).toContainText("after-refresh");
    await page.keyboard.press("Control+Backslash");
    await expect(page.locator(".fcp--active .fcp__body")).toContainText("after-refresh");
    const opened = app.waitForEvent("window");
    await page.getByRole("button", { name: "Open Commander in New Window" }).click();
    const second = await opened;
    await expect(second.locator(".fcp")).toHaveCount(2);
    await expect(page.locator(".fcp")).toHaveCount(2);
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = (async () => ({ response: 0, checkboxChecked: false })) as typeof dialog.showMessageBox;
    });
    await second.locator(".fc").focus();
    await second.keyboard.press("Backspace");
    await expect(second.locator(".fcp--active .fcp__body")).toContainText("sibling");
    // Every subsequent prompt is cancelled. Going up a second level and
    // jumping to the drive must both work with the original approval.
    await second.keyboard.press("Backspace");
    await expect(second.locator(".fcp--active .fcp__body")).toContainText(path.basename(path.dirname(folder)));
    await second
      .locator(".fcp--active")
      .getByRole("button", { name: /^Choose file source/ })
      .click();
    await second.getByRole("button", { name: "Local drive", exact: true }).click();
    await expect(second.locator('.fcp--active [data-role="path-line"]')).toHaveText(
      path.parse(folder).root.replaceAll(String.fromCharCode(92), "/") + "*.*",
    );
    await second
      .locator(".fcp--active .fcp__body")
      .dispatchEvent("contextmenu", { clientX: 300, clientY: 300, bubbles: true });
    await second.getByText("Forget folder access", { exact: true }).click();
    await expect(second.locator(".fcp--active .fcp__body")).toContainText("after-refresh");
    expect(await second.evaluate((root) => window.strideterm.commanderParent?.(root), folder)).toBeNull();
    assertNoRendererErrors(launched);
  } finally {
    await closeApp(launched);
  }
});

// eslint-disable-next-line no-empty-pattern -- Playwright requires destructuring the fixtures argument
test("isolated Commander rejects parent access even through the desktop bridge", async ({}, testInfo) => {
  const folder = testInfo.outputPath("isolated");
  await mkdir(folder, { recursive: true });
  const launched = await launchApp("seeded", {
    patchState(state) {
      Object.assign((state.workspaces as object[])[0], { cwd: folder, sandboxEnabled: true });
    },
  });
  const { page } = launched;
  try {
    await page.getByRole("button", { name: "Open Commander", exact: true }).click();
    await expect(page.locator(".fcp--active").getByRole("button", { name: "..", exact: true })).toBeDisabled();
    await page
      .locator(".fcp--active")
      .getByRole("button", { name: /^Choose file source/ })
      .click();
    await expect(page.getByRole("button", { name: "Local drive", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /New SSH connection/ })).toHaveCount(0);
    await expect(page.evaluate((root) => window.strideterm.commanderParent!(root), folder)).rejects.toThrow(
      /non-isolated/,
    );
  } finally {
    await closeApp(launched);
  }
});

// eslint-disable-next-line no-empty-pattern -- Playwright requires destructuring the fixtures argument
test("macOS Commander navigation, safe Backspace and confirmed transfers", async ({}, testInfo) => {
  test.skip(process.platform !== "darwin");
  const folder = testInfo.outputPath("mac");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "alpha.txt"), "alpha");
  await writeFile(path.join(folder, "beta.txt"), "beta");
  const launched = await launchApp("seeded", {
    patchState(state) {
      (state.workspaces as { cwd: string }[])[0].cwd = folder;
    },
  });
  const { page } = launched;
  const press = (key: string) => page.keyboard.press(key);
  try {
    await page.getByRole("button", { name: "Open Commander", exact: true }).waitFor();
    await press("Meta+Shift+n");
    await page.locator(".new-window-modal").getByRole("button", { name: "Close" }).click();
    await page.getByRole("button", { name: "Open Commander", exact: true }).click();
    const active = page.locator(".fcp--active");
    const row = (name: string) => active.locator(".fcp__row").filter({ hasText: name });
    await row("alpha").click();
    await press("Meta+y");
    await expect(page.locator(".fcq")).toContainText("alpha.txt");
    await press("Meta+y");
    await expect(page.locator(".fcq")).toHaveCount(0);
    await press("Meta+Shift+n");
    const dialog = page.getByRole("dialog", { name: "New Folder" });
    await dialog.getByRole("textbox").fill("destination");
    await press("Enter");
    await row("destination").click();
    for (const key of ["Backspace", "Meta+ArrowUp", "Control+PageUp"]) {
      await press("Meta+ArrowDown");
      await expect(row("..")).toBeVisible();
      await press(key);
      await expect(row("destination")).toBeVisible();
    }
    await press("Alt+ArrowLeft");
    await expect(row("..")).toBeVisible();
    await press("Alt+ArrowRight");
    await expect(row("destination")).toBeVisible();
    await press("Meta+Backspace");
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    for (const key of ["F8", "Delete"]) {
      await press(key);
      await expect(page.getByRole("alertdialog")).toContainText("destination");
      await press("Escape");
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
    }
    expect((await stat(path.join(folder, "destination"))).isDirectory()).toBe(true);
    await press("Tab");
    await row("destination").click();
    await press("Enter");
    await expect(row("..")).toBeVisible();
    await press("Tab");
    for (const [file, key, label] of [
      ["alpha", "Meta+v", "Copy"],
      ["beta", "Meta+Alt+v", "Move"],
    ]) {
      await row(file).click();
      await press("Meta+c");
      await press("Tab");
      await press(key);
      await page.locator(".confirm-dialog").getByRole("button", { name: label, exact: true }).click();
      await expect(row(file)).toBeVisible();
      expect(await readFile(path.join(folder, "destination", file + ".txt"), "utf8")).toBe(file);
      await press("Tab");
    }
    expect(await readFile(path.join(folder, "alpha.txt"), "utf8")).toBe("alpha");
    await expect(stat(path.join(folder, "beta.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    assertNoRendererErrors(launched);
  } finally {
    await closeApp(launched);
  }
});

// eslint-disable-next-line no-empty-pattern -- Playwright requires destructuring the fixtures argument
test("Commander empty area targets the clicked folder and native F7 reaches the list", async ({}, testInfo) => {
  const folder = testInfo.outputPath("context");
  await mkdir(path.join(folder, "nested"), { recursive: true });
  const launched = await launchApp("seeded", {
    patchState(state) {
      Object.assign((state.workspaces as object[])[0], { cwd: folder, sandboxEnabled: false });
    },
  });
  const { app, page } = launched;
  try {
    await page.getByRole("button", { name: "Open Commander", exact: true }).click();
    const right = page.locator(".fcp").nth(1);
    await right.locator(".fcp__row").filter({ hasText: "nested" }).dblclick();
    await expect(right.locator(".fcp__row")).toContainText("[..]");
    await page.keyboard.press("Tab");
    await right.locator(".fcp__body").click({ button: "right", position: { x: 50, y: 95 } });
    const menu = page.locator(".context-menu:visible");
    await expect(menu.getByText("New Folder…")).toBeVisible();
    await expect(menu).not.toContainText(/Delete|Rename|Cut/);
    await expect(menu.locator("button:not(:has(svg))")).toHaveCount(0);
    await menu.getByText("New Folder…").click();
    const dialog = page.getByRole("dialog", { name: "New Folder" });
    await dialog.getByRole("textbox").fill("from-blank");
    await page.keyboard.press("Enter");
    await expect(right.locator(".fcp__body")).toContainText("from-blank");
    expect((await stat(path.join(folder, "nested", "from-blank"))).isDirectory()).toBe(true);
    await right.locator(".fcp__row").filter({ hasText: "from-blank" }).click({ button: "right" });
    await expect(menu.getByText("Rename")).toBeVisible();
    await page.keyboard.press("Escape");
    await right.locator(".fcp__body").click({ position: { x: 50, y: 95 } });
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.isVisible())!;
      win.focus();
      for (const type of ["keyDown", "keyUp"] as const) win.webContents.sendInputEvent({ type, keyCode: "F7" });
    });
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    if (process.platform === "darwin") {
      await page.locator(".fc").dispatchEvent("keydown", {
        key: "MediaTrackPrevious",
        code: "MediaTrackPrevious",
        bubbles: true,
        cancelable: true,
      });
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
    }
    await app.evaluate(({ dialog }) => {
      const original = dialog.showMessageBox;
      dialog.showMessageBox = (async () => {
        dialog.showMessageBox = original;
        return { response: 1, checkboxChecked: false };
      }) as typeof original;
    });
    await right.getByRole("button", { name: /^Choose file source/ }).click();
    await right.getByRole("button", { name: "Local drive", exact: true }).click();
    const drive = path.parse(folder).root;
    await expect(right.locator('[data-role="path-line"]')).toHaveText(
      drive.replaceAll(String.fromCharCode(92), "/") + "*.*",
    );
    await expect(page.locator(".fcp").first().locator(".fcp__body")).toContainText("nested");
    await right.getByRole("button", { name: /^Choose file source/ }).click();
    await right.getByRole("button", { name: "Workspace", exact: true }).click();
    await expect(right.locator(".fcp__body")).toContainText("nested");
    assertNoRendererErrors(launched);
  } finally {
    await closeApp(launched);
  }
});
