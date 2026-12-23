import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

test("Files content search groups matches and reveals a line in the real editor", async ({ page }) => {
  const mock = await startMockServer({
    fixture: "workspace-grid",
    patchState(payload) {
      payload.appState.workspaceGrid = null;
      payload.workspace.workspace.activeViewId = "files:panel-files";
      payload.workspace.workspace.activePanelId = "panel-files";
      payload.appState.workspaces.find((ws: { id: string }) => ws.id === "ws-pr").activeViewId = "files:panel-files";
    },
  });
  try {
    const content = Array.from({ length: 140 }, (_, i) =>
      i === 107 ? "// needle on line 108" : "// line " + (i + 1),
    ).join("\n");
    await page.route("**/api/file/list", (route) =>
      route.fulfill({
        json: {
          path: "",
          entries: [{ name: "sample.ts", relativePath: "sample.ts", kind: "file", size: content.length }],
        },
      }),
    );
    for (const endpoint of ["preview", "read"])
      await page.route("**/api/file/" + endpoint, (route) =>
        route.fulfill({ json: { kind: "text", content, mimeType: "text/plain" } }),
      );
    await page.route("**/api/file/git-status", (route) =>
      route.fulfill({ json: { isRepo: false, entries: {}, directories: {} } }),
    );
    await openApp(page, mock);
    const button = page.getByRole("button", { name: "Search contents", exact: true });
    await expect(button).toHaveCount(0);
    await page.evaluate(() => {
      const store = (
        document.querySelector("#app") as unknown as {
          __vue_app__: {
            config: {
              globalProperties: {
                $pinia: { _s: Map<string, { isRemoteTransport: boolean; getApi: () => Record<string, unknown> }> };
              };
            };
          };
        }
      ).__vue_app__.config.globalProperties.$pinia._s.get("app")!;
      const api = store.getApi();
      api.isRemote = false;
      api.fileContentSearch = async ({ query }: { query: string }) => ({
        matches: query === "needle" ? [12, 108].map((line) => ({ path: "sample.ts", line, preview: "needle" })) : [],
        partial: false,
      });
      store.isRemoteTransport = false;
    });
    await button.click();
    const input = page.getByRole("textbox", { name: "Text to find" });
    await expect(input).toBeFocused();
    await input.fill("needle");
    await input.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Search file contents" });
    await expect(dialog.getByText("sample.ts")).toHaveCount(1);
    await dialog.getByRole("button", { name: /108.*needle/ }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator(".file-editor .view-lines")).toContainText("needle on line 108");
    const tabs = page.locator(".file-manager__editor-tabs");
    await tabs.getByRole("button", { name: "Pin sample.ts", exact: true }).click();
    await expect(tabs.getByRole("button", { name: "Close all", exact: true })).toBeDisabled();
    await tabs.getByRole("button", { name: "Close sample.ts", exact: true }).click();
    await expect(page.locator(".file-editor .view-lines")).toHaveCount(0);
    await tabs.getByRole("button", { name: "Reopen closed" }).click();
    await expect(page.locator(".file-editor .view-lines")).toContainText("needle on line 108");
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});
