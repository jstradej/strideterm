import { test, expect, type Page } from "@playwright/test";
import { loadFixture, startMockServer } from "../mock-server.js";
import { assertNoErrors, openApp } from "./helpers.js";

test.use({ hasTouch: true, isMobile: true });
let mock: Awaited<ReturnType<typeof startMockServer>>;
test.beforeAll(async () => {
  mock = await startMockServer({
    fixture: "multi-workspace",
    patchState(payload) {
      const now = Date.now();
      const sessionId = "ws-frontend:panel-claude";
      const at = new Date(now - 300000).toISOString();
      payload.appState.workspaces[0].lastWorkedAt = at;
      const task = loadFixture("activity-forest").appState.workspaces.at(-1);
      task.task.startedAt = new Date(now - 7500000).toISOString();
      task.name = "Review the mobile layout and narrow split pane";
      payload.appState.workspaces.push(task);
      payload.appState.profiles[0].workspaceIds.push(task.id);
      payload.taskRunner = { [task.id]: { state: "judge-evaluating" } };
      payload.attention.byWorkspace["ws-infra"] = {
        count: 1,
        latestAt: at,
        alerts: [
          {
            workspaceId: "ws-infra",
            projectId: "ws-infra",
            panelId: "panel-shell-3",
            sessionId: "ws-infra:panel-shell-3",
            alertId: "result1",
            kind: "completed",
            detail: "hook:Stop",
            title: "Codex",
            tier: 1,
            urgency: "normal",
            exitCode: null,
            at,
          },
        ],
      };
      payload.attention.byWorkspace["ws-frontend"] = {
        count: 1,
        latestAt: at,
        alerts: [
          {
            workspaceId: "ws-frontend",
            projectId: "ws-frontend",
            panelId: "panel-claude",
            sessionId,
            alertId: "question1",
            kind: "question",
            message: "Which test suite should I run?",
            title: "Claude Code",
            tier: 1,
            urgency: "normal",
            at,
          },
        ],
      };
      payload.attention.sessions = {
        "ws-backend:panel-tests": {
          workspaceId: "ws-backend",
          panelId: "panel-tests",
          activity: "running",
          agentLike: true,
          hasUserInput: true,
          activityStartedAt: now - 600000,
        },
      };
    },
  });
});
test.afterAll(async () => mock.close());
async function showDashboard(page: Page) {
  const menu = page.locator(".mobile-hamburger");
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("button", { name: "Dashboard", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Dashboard" })).toBeVisible();
}
test.beforeEach(async ({ page }) => {
  await page.route("**/api/agent-usage/read", (route) => {
    const checkedAt = Date.now();
    return route.fulfill({
      json: ["claude", "codex"].map((provider, i) => ({
        provider,
        checkedAt,
        windows: [
          { label: "Weekly", usedPercent: i ? 34 : 87, resetsAt: checkedAt + 86400000, durationMinutes: 10080 },
        ],
      })),
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page, mock);
  await showDashboard(page);
});

test("phone and tablet rotation preserves the board and reachable, unclipped controls", async ({ page }, testInfo) => {
  const dialog = page.getByRole("dialog", { name: "Dashboard" });
  await expect(dialog.getByText("87% used")).toBeVisible();
  await expect(dialog.getByText("Frontend App · Claude Code")).toBeVisible();
  await expect(dialog.getByRole("region", { name: "Active terminal sessions" })).toContainText("Backend API");
  await expect(dialog.getByRole("region", { name: "Running agents" })).toContainText("Review the mobile layout");
  await expect(dialog.getByRole("region", { name: "Ready to review" })).toContainText("Infrastructure");
  for (const [width, height] of [
    [390, 844],
    [844, 390],
    [768, 1024],
    [1024, 768],
    [320, 568],
    [568, 320],
    [1280, 800],
  ]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(
      (light) => {
        if (light) {
          document.documentElement.dataset.theme = "light";
          document.documentElement.dataset.palette = "autumn";
        } else {
          delete document.documentElement.dataset.theme;
          delete document.documentElement.dataset.palette;
        }
      },
      width === 320 || width === 844 || width === 1024,
    );
    await expect.poll(() => dialog.evaluate((el) => el.clientWidth)).toBe(width);
    await dialog.locator(".scroll").evaluate((el) => (el.scrollTop = 0));
    const dimensions = await dialog.evaluate((el) => {
      const controls = Array.from(el.querySelectorAll("button"));
      const left = el.querySelector(".needs")!.getBoundingClientRect();
      const right = el.querySelector(".running")!.getBoundingClientRect();
      return {
        overflow: Array.from(el.querySelectorAll(".scroll, .board, section, button, .top")).some(
          (node) => node.scrollWidth > node.clientWidth + 1,
        ),
        small: controls
          .filter((node) => node.offsetHeight < 44 || node.offsetWidth < 44)
          .map((node) => node.outerHTML.slice(0, 100)),
        columns: Math.abs(left.y - right.y) < 1 ? 2 : 1,
      };
    });
    expect(dimensions).toEqual({ overflow: false, small: [], columns: width >= 680 ? 2 : 1 });
    await page.screenshot({ path: testInfo.outputPath("dashboard-" + width + ".png") });
    await dialog.getByRole("region", { name: "Workspaces" }).getByRole("button").last().click({ trial: true });
    await expect(dialog.getByRole("button", { name: "Back to workspace" })).toBeInViewport();
  }
  await dialog.getByRole("region", { name: "Needs you" }).getByRole("button").click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".notification-center [data-notification-session]:visible").first()).toContainText(
    "Frontend App",
  );
  assertNoErrors(page);
});
test("customization survives launch, reset restores the workspace start", async ({ page }) => {
  const dialog = page.getByRole("dialog", { name: "Dashboard" });
  const edit = dialog.getByRole("button", { name: "Customize dashboard" });
  await edit.click();
  await dialog.getByLabel("Open dashboard on startup").check();
  await dialog.getByLabel("Usage limits").uncheck();
  await page.setViewportSize({ width: 844, height: 390 });
  await page.keyboard.press("Escape");
  await expect(dialog.getByRole("region", { name: "Needs you" })).toBeVisible();
  await expect(dialog.getByRole("region", { name: "Usage limits" })).toHaveCount(0);
  await page.reload();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("region", { name: "Usage limits" })).toHaveCount(0);
  await edit.click();
  await dialog.getByRole("button", { name: "Restore defaults" }).click();
  await edit.click();
  await expect(dialog.getByText("34% used")).toBeVisible();
  await page.reload();
  await expect(page.locator(".mobile-hamburger")).toBeVisible();
  await expect(dialog).toHaveCount(0);
  assertNoErrors(page);
});
test("details opens the usage tab", async ({ page }) => {
  await page.getByRole("button", { name: "Open usage details" }).click();
  await expect(page.locator(".notification-center")).toBeVisible();
  await expect(page.locator(".notification-center")).toContainText("Codex");
  assertNoErrors(page);
});

test("active terminal opens its workspace and tab", async ({ page }) => {
  const dialog = page.getByRole("dialog", { name: "Dashboard" });
  await dialog.getByRole("region", { name: "Active terminal sessions" }).getByRole("button").click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".mobile-tab-picker__trigger")).toHaveAttribute("data-view-id", "ws-backend:panel-tests");
  assertNoErrors(page);
});
