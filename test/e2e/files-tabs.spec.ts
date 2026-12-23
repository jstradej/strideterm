import { test, expect, type Page } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

const files = {
  "alpha.ts": "export const alpha = 1;\n",
  "beta.ts": "export const beta = 2;\n",
  "gamma.ts": "export const gamma = 3;\n",
};

async function openFiles(page: Page) {
  const mock = await startMockServer({
    fixture: "workspace-grid",
    patchState(payload) {
      payload.appState.workspaceGrid = null;
      payload.workspace.workspace.activeViewId = "files:panel-files";
      payload.workspace.workspace.activePanelId = "panel-files";
      payload.appState.workspaces.find((ws: { id: string }) => ws.id === "ws-pr").activeViewId = "files:panel-files";
    },
  });
  await page.route("**/api/file/list", (route) =>
    route.fulfill({
      json: {
        path: "",
        entries: Object.keys(files).map((relativePath) => ({
          name: relativePath,
          relativePath,
          kind: "file",
          size: files[relativePath as keyof typeof files].length,
        })),
      },
    }),
  );
  for (const endpoint of ["preview", "read"])
    await page.route("**/api/file/" + endpoint, (route) => {
      const relativePath = route.request().postDataJSON()?.relativePath as keyof typeof files;
      return route.fulfill({ json: { kind: "text", content: files[relativePath] || "", mimeType: "text/plain" } });
    });
  await page.route("**/api/file/git-status", (route) =>
    route.fulfill({ json: { isRepo: false, entries: {}, directories: {} } }),
  );
  try {
    await openApp(page, mock);
    await expect(page.locator(".workspace-pane__body--files")).toBeVisible();
    return mock;
  } catch (error) {
    await mock.close();
    throw error;
  }
}

function tab(page: Page, name: string) {
  return page.locator(".file-manager__editor-tab").filter({ hasText: name });
}

function tabNames(page: Page) {
  return page.locator(".file-manager__editor-tab-name");
}

async function openTab(page: Page, name: string) {
  await page.locator(".tree-node__label").filter({ hasText: name }).click();
  await expect(tab(page, name)).toBeVisible();
}

async function dirtyActiveFile(page: Page, marker: string) {
  const editor = page.locator(".file-preview .monaco-editor");
  await editor.locator(".view-line").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(`// ${marker}`);
  await expect(page.getByRole("button", { name: "Discard changes", exact: true })).toBeVisible();
}

test("pins multiple file tabs to the front and protects them from bulk close", async ({ page }) => {
  const mock = await openFiles(page);
  try {
    await openTab(page, "alpha.ts");
    await openTab(page, "beta.ts");
    await openTab(page, "gamma.ts");
    const tabs = page.locator(".file-manager__editor-tab");
    await tab(page, "gamma.ts").getByRole("button", { name: "Pin gamma.ts" }).click();
    await expect(tabNames(page)).toHaveText(["gamma.ts", "alpha.ts", "beta.ts"]);
    await tab(page, "beta.ts").getByRole("button", { name: "Pin beta.ts" }).click();
    await expect(tabs).toHaveCount(3);
    await expect(tabNames(page)).toHaveText(["gamma.ts", "beta.ts", "alpha.ts"]);
    await page.getByRole("button", { name: "Close unmodified", exact: true }).click();
    await expect(tabNames(page)).toHaveText(["gamma.ts", "beta.ts"]);
    await expect(page.getByRole("button", { name: "Unpin beta.ts" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Unpin gamma.ts" })).toBeVisible();
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("Close others can cancel or confirm removal of multiple dirty tabs", async ({ page }) => {
  const mock = await openFiles(page);
  try {
    await openTab(page, "alpha.ts");
    await openTab(page, "beta.ts");
    await openTab(page, "gamma.ts");
    await tab(page, "alpha.ts").click();
    await dirtyActiveFile(page, "keep alpha draft");
    await tab(page, "beta.ts").click();
    await dirtyActiveFile(page, "keep beta draft");
    await tab(page, "gamma.ts").click();

    await page.getByRole("button", { name: "Close others", exact: true }).click();
    const dialog = page.locator(".confirm-dialog");
    await expect(dialog).toContainText("Close other files?");
    await expect(dialog).toContainText("alpha.ts");
    await expect(dialog).toContainText("beta.ts");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.locator(".file-manager__editor-tab")).toHaveCount(3);

    await page.getByRole("button", { name: "Close others", exact: true }).click();
    await page.locator(".confirm-dialog").getByRole("button", { name: "Discard and close", exact: true }).click();
    await expect(tab(page, "gamma.ts")).toBeVisible();
    await expect(tab(page, "alpha.ts")).toHaveCount(0);
    await expect(tab(page, "beta.ts")).toHaveCount(0);
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("closed-tab history reopens clean files while dirty close stays protected", async ({ page }) => {
  const mock = await openFiles(page);
  try {
    await openTab(page, "alpha.ts");
    await openTab(page, "beta.ts");
    await tab(page, "beta.ts").click();
    await dirtyActiveFile(page, "unsaved beta");

    await tab(page, "beta.ts").getByRole("button", { name: "Close beta.ts" }).click();
    const dirtyDialog = page.locator(".confirm-dialog");
    await expect(dirtyDialog).toContainText("Close file with unsaved changes?");
    await dirtyDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(tab(page, "beta.ts")).toBeVisible();

    await tab(page, "alpha.ts").getByRole("button", { name: "Close alpha.ts" }).click();
    await expect(tab(page, "alpha.ts")).toHaveCount(0);
    await page.getByRole("button", { name: "Reopen closed", exact: true }).click();
    await expect(tab(page, "alpha.ts")).toBeVisible();
    await expect(page.locator(".file-preview .view-lines")).toContainText("export const alpha");
    await expect(tab(page, "beta.ts").getByLabel("Unsaved changes")).toBeVisible();
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});
