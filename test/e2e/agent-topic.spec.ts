import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { assertNoErrors, openApp } from "./helpers.js";

for (const width of [1280, 390]) {
  test(`an agent's topic names the tab until it is cleared at ${width}px`, async ({ page }, testInfo) => {
    const workspaceId = "ws-frontend";
    const panelId = "panel-shell";
    const sessionId = `${workspaceId}:${panelId}`;
    const signal: Record<string, unknown> = {
      sessionId,
      workspaceId,
      panelId,
      activity: "idle",
      agentLike: true,
      hasUserInput: true,
    };
    const mock = await startMockServer({
      fixture: "multi-workspace",
      patchState(payload) {
        payload.attention.byWorkspace = {};
        payload.attention.sessions = { [sessionId]: signal };
      },
    });
    try {
      await page.setViewportSize({ width, height: 840 });
      await openApp(page, mock);
      const phone = width < 600;
      if (phone) await page.locator(".mobile-tab-picker__trigger").click();
      const name = phone
        ? page.locator(".mobile-tab-picker__item--active .mobile-tab-picker__name")
        : page.locator(`.tab[data-view-id="${sessionId}"] > span`).first();
      const stored = (await name.textContent())!.trim();
      signal.tabTitle = { primary: "Fix the login", suffix: "Claude Code" };
      mock.publishAttention(workspaceId, []);
      await expect(name).toHaveText("Fix the login (Claude Code)");
      await page.screenshot({ path: testInfo.outputPath(`topic-${width}.png`) });
      delete signal.tabTitle;
      mock.publishAttention(workspaceId, []);
      await expect(name).toHaveText(stored);
      assertNoErrors(page);
    } finally {
      await page.close();
      await mock.close();
    }
  });
}
