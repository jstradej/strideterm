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

    // Click through an idle tab. Previous should still reach it from the overview.
    await page.locator('.tab[data-view-id="ws-feature:panel-claude"]').click();
    await page.locator('.tab[data-view-id="ws-feature:panel-shell"]').click();
    await open();
    await expect(page.getByRole("button", { name: "All", pressed: true, exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Running 2" })).toBeVisible();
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
      // Both HTTP bootstrap and the WebSocket restore should start on the same tab.
      const origin = payload.appState.workspaces.find((ws: { id: string }) => ws.id === "ws-pr");
      for (const ws of [origin, payload.workspace.workspace]) {
        ws.activePanelId = "panel-shell";
        ws.activeViewId = "ws-pr:panel-shell";
      }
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

test("Preview preserves the search and only opening a tab changes Recently viewed", async ({ page }) => {
  const mock = await startMockServer({
    fixture: "workspace-grid",
    patchState(payload) {
      payload.appState.workspaceGrid = null;
      payload.attention.sessions = {
        "ws-feature:panel-claude": { workspaceId: "ws-feature", agentLike: true, activity: "running" },
      };
    },
  });
  const search = page.getByRole("combobox", { name: "Search workspaces and tabs" });
  const preview = page.getByRole("dialog", { name: "Terminal preview" });
  const recent = page.getByRole("button", { name: "Recently viewed" });
  const origin = page.locator('.terminal-host[data-session-id^="ws-pr:"]');
  const target = page.locator('.terminal-host[data-session-id="ws-feature:panel-claude"]');
  const open = async () => {
    await page.keyboard.press("Control");
    await page.keyboard.press("Control");
    await expect(search).toBeFocused();
  };
  let reads = 0;
  try {
    await page.route("**/api/terminal/replay", async (route) => {
      expect(route.request().postDataJSON().sessionId).toBe("ws-feature:panel-claude");
      await route.fulfill({ json: { data: "build\r\n\x1b[32mready " + ++reads + "\x1b[0m\x1b[6n" } });
    });
    await openApp(page, mock);
    await expect(origin).toBeVisible();
    mock.terminalInputs.length = 0;
    await open();
    await search.fill("strideterm claude");
    await expect(page.getByRole("option", { selected: true })).toContainText("Claude Code");
    await search.press("ArrowLeft");
    await search.press("ArrowRight");
    await expect(search).toBeFocused();
    await search.press("ArrowRight");
    await expect(preview.locator("pre")).toHaveText("build\nready 1");
    await page.keyboard.press("Tab");
    await expect(preview.getByRole("button", { name: "Back to sessions" })).toBeFocused();
    await preview.getByRole("button", { name: "Refresh preview" }).click();
    await expect(preview.locator("pre")).toHaveText("build\nready 2");
    await page.keyboard.press("ArrowLeft");
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("strideterm claude");
    await search.press("ArrowRight");
    await expect(preview).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(search).toBeFocused();
    await expect(origin).toBeVisible();
    await expect(target).toHaveCount(0);
    expect(mock.terminalInputs).toEqual([]);
    await search.fill("");
    await recent.click();
    await expect(page.getByRole("option")).toHaveCount(1);
    await expect(page.getByRole("option")).toContainText("PR test");
    await page.getByRole("button", { name: "Running 1" }).click();
    await search.press("ArrowRight");
    await expect(preview.locator("pre")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(target).toBeVisible();
    await expect(preview).toBeHidden();
    await open();
    await recent.click();
    const rows = page.getByRole("option");
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText("strideterm");
    await expect(rows.last()).toContainText("PR test");
    await search.fill("PR test");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("PR test");
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test.describe("Touch navigation", () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
  test("the magnifier shows running sessions and unreviewed results together above the keyboard", async ({
    page,
  }, testInfo) => {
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
    try {
      await page.addInitScript(() => {
        window.StridetermViewport = { postMessage: () => {} };
      });
      await openApp(page, mock);
      mock.publishAttention("ws-feature", [
        {
          projectId: "ws-feature",
          sessionId: "ws-feature:panel-claude",
          panelId: "panel-claude",
          alertId: "finished-agent",
          title: "Claude Code",
          kind: "completed",
          detail: "hook:Stop",
          urgency: "normal",
          tier: 1,
          exitCode: 0,
          at: new Date().toISOString(),
        },
      ]);
      await expect(page.locator('[data-role="notification-bell"]:visible .notification-bell__badge')).toHaveText("1");
      await page.getByRole("button", { name: "Search files and sessions", exact: true }).tap();
      const dialog = page.getByRole("dialog", { name: "Session navigator" });
      await expect(dialog.getByRole("combobox")).toBeFocused();
      await page.evaluate(() => window.__stridetermViewport!.update({ width: 375, height: 812, bottom: 380 }));
      const rows = dialog.getByRole("option");
      await expect(rows.nth(0)).toContainText("running");
      await expect(rows.nth(1)).toContainText("running");
      await expect(rows.nth(2)).toContainText("finished");
      await expect(dialog.locator(".navigator__section").nth(1)).toHaveText("Finished · Needs review");
      await expect(rows.nth(2)).toBeInViewport({ ratio: 1 });
      const result = (await rows.nth(2).boundingBox())!;
      expect(result.y + result.height).toBeLessThanOrEqual(812 - 380);
      await page.screenshot({ path: testInfo.outputPath("sessions-overview.png") });
      await rows.nth(2).tap();
      await expect(page.locator('.terminal-host[data-session-id="ws-feature:panel-claude"]')).toBeVisible();
      assertNoErrors(page);
    } finally {
      await page.close();
      await mock.close();
    }
  });

  test("the eye previews the active terminal without typing or switching tabs", async ({ page }) => {
    const id = "ws-frontend:panel-shell";
    const mock = await startMockServer({ fixture: "multi-workspace" });
    try {
      await openApp(page, mock);
      await expect(page.locator(`.terminal-host[data-session-id="${id}"] .xterm-screen`)).toBeVisible();
      mock.sendTerminalData(id, "\r\nlocal preview\r\n");
      await page.keyboard.press("Control");
      await page.keyboard.press("Control");
      const recent = page.getByRole("button", { name: "Recently viewed" });
      await recent.tap();
      await page.getByRole("button", { name: /^Preview / }).tap();
      const preview = page.getByRole("dialog", { name: "Terminal preview" });
      await expect(preview.locator("pre")).toContainText("local preview");
      await preview.getByRole("button", { name: "Back to sessions" }).tap();
      await expect(recent).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByRole("combobox", { name: "Search workspaces and tabs" })).toBeFocused();
      assertNoErrors(page);
    } finally {
      await page.close();
      await mock.close();
    }
  });
});
