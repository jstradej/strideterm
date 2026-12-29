import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

test("Sessions opens the highlighted tab, focuses it and toggles back across workspaces", async ({ page }) => {
  // Exercise the desktop focus policy with real xterms. Web clients deliberately leave focus to their composer.
  await page.route(
    (url) => url.pathname === "/transport.ts" && !url.searchParams.has("original-transport"),
    async (route) => {
      const real = JSON.stringify(route.request().url().split("?")[0] + "?original-transport");
      await route.fulfill({
        contentType: "application/javascript",
        body: `
          export * from ${real};
          import {createTransport as createOriginal} from ${real};
          export function createTransport(...args) {
            return Object.assign(createOriginal(...args), {isRemote:false});
          }
        `,
      });
    },
  );
  const mock = await startMockServer({
    fixture: "workspace-grid",
    patchState(payload) {
      payload.appState.workspaceGrid = null;
      payload.attention.sessions = {
        "ws-pr:panel-claude": { workspaceId: "ws-pr", agentLike: true, activity: "running" },
        "ws-feature:panel-shell": { workspaceId: "ws-feature", activity: "running" },
      };
    },
  });
  const search = page.getByRole("combobox", { name: "Search workspaces and tabs" });
  const open = async () => {
    await page.keyboard.press("Control");
    await page.keyboard.press("Control");
    await expect(search).toBeFocused();
  };
  const agent = page.locator('.terminal-host[data-session-id="ws-pr:panel-claude"] .xterm-helper-textarea');
  const shell = page.locator('.terminal-host[data-session-id="ws-feature:panel-shell"] .xterm-helper-textarea');
  try {
    await openApp(page, mock);
    await agent.focus();
    await open();
    const highlighted = page.getByRole("option", { selected: true });
    await expect(highlighted).toContainText("Agent");
    await search.press("Enter");
    await expect(agent).toBeFocused();

    await open();
    await search.press("ArrowDown");
    await expect(highlighted).toContainText("Terminal");
    await expect(highlighted).toContainText("strideterm");
    await search.press("Enter");
    await expect(search).toBeHidden();
    await expect(shell).toBeFocused();

    await open();
    await expect(page.getByRole("button", { name: /Previous.*PR test/ })).toBeVisible();
    await search.press("ArrowLeft");
    await expect(search).toBeHidden();
    await expect(agent).toBeFocused();
    await open();
    await search.press("ArrowLeft");
    await expect(shell).toBeFocused();
    await expect(search).toBeHidden();

    // Click through an idle tab. It should still be reachable from the Running filter.
    await page.locator('.tab[data-view-id="ws-feature:panel-claude"]').click();
    await page.locator('.tab[data-view-id="ws-feature:panel-shell"]').click();
    await open();
    await expect(page.getByRole("button", { name: "Running 2", pressed: true })).toBeVisible();
    await search.fill("shell");
    await search.press("ArrowLeft");
    await expect(search).toBeFocused();
    expect(await search.evaluate((el: HTMLInputElement) => el.selectionStart)).toBe(4);
    await search.fill("");
    await page.getByRole("button", { name: /Previous.*strideterm.*Claude Code/ }).click();
    await expect(
      page.locator('.terminal-host[data-session-id="ws-feature:panel-claude"] .xterm-helper-textarea'),
    ).toBeFocused();
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("Previous skips the workspace's restored tab when jumping directly to an alert", async ({ page }) => {
  const mock = await startMockServer({
    fixture: "workspace-grid",
    patchState(payload) {
      payload.appState.workspaceGrid = null;
      const feature = payload.appState.workspaces.find((ws: { id: string }) => ws.id === "ws-feature");
      feature.activePanelId = "panel-shell";
      feature.activeViewId = "ws-feature:panel-shell";
    },
  });
  const target = page.locator('.terminal-host[data-session-id="ws-feature:panel-claude"]');
  const origin = page.locator('.terminal-host[data-session-id="ws-pr:panel-shell"]');
  try {
    await openApp(page, mock);
    await expect(origin).toBeVisible();
    mock.publishAttention("ws-feature", [
      {
        projectId: "ws-feature",
        sessionId: "ws-feature:panel-claude",
        panelId: "panel-claude",
        alertId: "question-agent",
        title: "Claude Code",
        kind: "question",
        detail: "hook:Notification:agent_needs_input",
        message: "Ready?",
        urgency: "normal",
        tier: 1,
        exitCode: null,
        at: new Date().toISOString(),
      },
    ]);
    const bell = page.locator('[data-role="notification-bell"]:visible');
    await expect(bell.locator(".notification-bell__badge")).toHaveText("1");
    await bell.click();
    await page.locator(".notification-item").getByRole("button", { name: "Open terminal" }).click();
    await expect(target).toBeVisible();
    await page.keyboard.press("Control");
    await page.keyboard.press("Control");
    const search = page.getByRole("combobox", { name: "Search workspaces and tabs" });
    await expect(search).toBeFocused();
    await expect(page.locator(".navigator__previous")).toContainText("PR test", { timeout: 1500 });
    await search.press("ArrowLeft");
    await expect(origin).toBeVisible();
    await expect(origin.locator(".xterm-helper-textarea")).not.toBeFocused();
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});
