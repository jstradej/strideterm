import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { assertNoErrors, openApp } from "./helpers.js";

for (const width of [1280, 390]) {
  test(`OSC 7501 updates a remote tab without ringing the bell at ${width}px`, async ({ page }) => {
    const workspaceId = "ws-frontend";
    const panelId = "panel-shell";
    const sessionId = workspaceId + ":" + panelId;
    const signal = {
      sessionId,
      workspaceId,
      panelId,
      programStatus: "working",
      activity: "idle",
      agentLike: false,
      hasUserInput: false,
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
      const label = page.locator(
        phone ? ".mobile-tab-picker__trigger-status" : `.tab[data-view-id="${sessionId}"] .tab__status-text`,
      );
      await expect(label).toBeVisible();
      await expect(label).toHaveText("Working");
      const badge = page.locator('[data-role="notification-bell"]:visible .notification-bell__badge');
      await expect(badge).toHaveText("");
      for (const [status, display] of [
        ["permission", "Permission"],
        ["auth", "Sign in"],
        ["question", "Question"],
        ["working", "Working"],
        ["error", "Error"],
      ]) {
        signal.programStatus = status;
        mock.publishAttention(workspaceId, []);
        await expect(label).toHaveText(display);
        await expect(badge).toHaveText("");
        if (status === "permission") {
          if (phone) {
            await page.locator(".mobile-tab-picker__trigger").click();
            await expect(page.locator(".mobile-tab-picker__status").filter({ hasText: display })).toBeVisible();
            await page.locator(".mobile-tab-picker__backdrop").click();
          } else {
            await expect(page.locator('.workspace-card__status-dot[title="Permission needed"]')).toBeVisible();
          }
        }
      }
      signal.programStatus = "idle";
      mock.publishAttention(workspaceId, []);
      await expect(label).toHaveText("");
      await expect(badge).toHaveText("");
      if (phone) {
        Object.assign(signal, { alertKind: "question", programStatus: "working" });
        mock.publishAttention(workspaceId, []);
        await expect(label).toHaveText("Question");
        signal.programStatus = "done";
        mock.publishAttention(workspaceId, []);
        await expect(label).toHaveText("Question");
        Object.assign(signal, { alertKind: null, programStatus: "working" });
        mock.publishAttention(workspaceId, []);
        await expect(label).toHaveText("Working");
      }
      assertNoErrors(page);
    } finally {
      await page.close();
      await mock.close();
    }
  });
}

test("desktop and mobile reconnects only answer the live query following a replay", async ({ page, browser }) => {
  const sessionId = "ws-frontend:panel-shell";
  const mock = await startMockServer({
    fixture: "multi-workspace",
    terminalReplay: { [sessionId]: "\x1b[3;4H\x1b[6n\x1b[?1;1S\x1b[?2;1S\x1b]7501;?\x1b\\" },
    terminalOutput: { [sessionId]: "\x1b[4;5H\x1b[6n" },
  });
  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    for (const [client, reload] of [
      [page, false],
      [mobile, false],
      [mobile, true],
    ] as const) {
      mock.terminalInputs.length = 0;
      if (reload) await client.reload();
      else await openApp(client, mock);
      // The final cursor report proves both writes have been parsed.
      await expect
        .poll(() => mock.terminalInputs.filter((input) => input.sessionId === sessionId))
        .toEqual([{ sessionId, data: "\x1b[4;5R" }]);
      assertNoErrors(client);
    }
  } finally {
    await mobile.close();
    await page.close();
    await mock.close();
  }
});
