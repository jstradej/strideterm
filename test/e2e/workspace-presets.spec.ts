import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import type { useAppStore } from "../../src/stores/app.js";
import type { WorkspaceState } from "../../electron/shared/types/state.js";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

test("save, export, reimport and create a workspace with fresh split tab identities", async ({ page }) => {
  const mock = await startMockServer({
    fixture: "mobile-git",
    patchState(payload) {
      const ws = payload.appState.workspaces[0];
      ws.name = "Web development";
      ws.panels[0].title = "Dev server";
      ws.panels[0].command = "npm run dev";
      ws.panels.push({ id: "site", title: "Preview", command: "http://localhost:3000", shell: true });
      ws.splitLayout = "cols";
      ws.splitViewIds = [ws.id + ":" + ws.panels[0].id, "browser:site"];
      payload.workspace.workspace = ws;
    },
  });
  try {
    await openApp(page, mock);
    await page.evaluate(() => {
      const root = document.querySelector("#app") as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: { _s: Map<string, ReturnType<typeof useAppStore>> } } } };
      };
      const store = root.__vue_app__.config.globalProperties.$pinia._s.get("app")!;
      store.isRemoteTransport = false;
      Object.assign(store.getApi(), {
        isRemote: false,
        saveWorkspace: async (draft: WorkspaceState) => {
          Object.assign(window, { savedTemplateDraft: draft });
          return store.payload;
        },
        activateWorkspace: async () => store.payload,
      });
    });
    await page.locator(".workspace-card").filter({ hasText: "Web development" }).first().click({ button: "right" });
    await page.getByRole("button", { name: /Save as template/ }).click();
    await page.getByRole("button", { name: "Save template", exact: true }).click();
    await page.locator("button.sidebar__icon-btn[title^='Open the New Workspace picker']").click();
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export Web development" }).click();
    const json = await readFile(await (await download).path(), "utf8");
    expect(JSON.parse(json).splitViewIds).toEqual(["tab:0", "tab:1"]);
    await page.getByRole("button", { name: "Delete Web development" }).click();
    await expect(page.locator(".saved-template__open")).toHaveCount(0);
    await page
      .locator(".template-tools input[type=file]")
      .setInputFiles({ name: "template.json", mimeType: "application/json", buffer: Buffer.from(json) });
    const command = page.getByLabel("Dev server command");
    await expect(command).toHaveValue("npm run dev");
    await command.fill("npm test");
    await page.getByRole("button", { name: "Choose directory…" }).click();
    await expect(page.getByRole("heading", { name: "Create workspace from template" })).toBeVisible();
    const save = page.getByRole("button", { name: "Save workspace", exact: true });
    await expect(save).toBeDisabled();
    await page.locator('input[name="cwd"]').fill("/tmp/new-project");
    await save.click();
    const readDraft = () =>
      page.evaluate(() => (window as Window & { savedTemplateDraft?: WorkspaceState }).savedTemplateDraft);
    await expect.poll(readDraft).toBeTruthy();
    const draft = (await readDraft())!;
    expect(draft.id).not.toBe("ws-app");
    expect(draft.cwd).toBe("/tmp/new-project");
    expect(draft.panels[0]).toMatchObject({ title: "Dev server", command: "npm test", startup: "manual" });
    expect(draft.splitViewIds).toEqual([draft.id + ":" + draft.panels[0].id, "browser:" + draft.panels[1].id]);
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});
