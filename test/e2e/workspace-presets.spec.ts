import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

let mock: Awaited<ReturnType<typeof startMockServer>>;
test.beforeAll(async () => { mock = await startMockServer({ fixture: "empty-state" }); });
test.afterAll(async () => { await mock.close(); });

test("review a saved template and open a fresh workspace editor with its tabs", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("strideterm.workspaceTemplates.v1.local.default", JSON.stringify([{
        version: 1,
        name: "Web development",
        icon: "🌐",
        color: "#123456",
        panels: [{ title: "Dev server", command: "npm run dev -- --host 127.0.0.1" }],
        splitLayout: null,
        splitViewIds: [],
        unsupported: [],
      }]));
    });
    await openApp(page, mock);
    await page.locator("button.sidebar__icon-btn[title^='Open the New Workspace picker']").click();
    await page.locator(".saved-template__open").click();
    const command = page.getByLabel("Dev server command");
    await expect(command).toHaveValue("npm run dev -- --host 127.0.0.1");
    await command.fill("npm run dev");
    await page.getByRole("button", { name: "Choose directory…" }).click();
    await expect(page.getByRole("heading", { name: "Create workspace from template" })).toBeVisible();
    await expect(page.locator('input[placeholder="optional boot command"]')).toHaveValue("npm run dev");
    await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("Web development");
    assertNoErrors(page);
});
