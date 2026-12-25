import { test, expect, type Page } from "@playwright/test";
import { loadFixture, startMockServer } from "../mock-server.js";
import { assertNoErrors, openApp } from "./helpers.js";

type Mock = Awaited<ReturnType<typeof startMockServer>>;
let mock: Mock;
let quiet: Mock;

test.beforeAll(async () => {
  quiet = await startMockServer({ fixture: "multi-workspace" });
  mock = await startMockServer({
    fixture: "multi-workspace",
    patchState(payload) {
      const now = Date.now();
      const at = new Date(now - 300000).toISOString();
      payload.appState.workspaces.forEach((workspace: { lastWorkedAt?: string }, index: number) => {
        workspace.lastWorkedAt = new Date(now - (index + 1) * 300000).toISOString();
      });
      const task = loadFixture("activity-forest").appState.workspaces.at(-1);
      task.task.startedAt = new Date(now - 7500000).toISOString();
      task.name = "Review the mobile layout and narrow split pane";
      const paused = structuredClone(task);
      paused.id = "ws-paused";
      paused.name = "Upgrade the payment client";
      paused.task = { ...paused.task, state: "paused", currentRound: 3, maxRounds: 10 };
      payload.appState.workspaces.push(task, paused);
      payload.appState.profiles[0].workspaceIds.push(task.id, paused.id);
      payload.taskRunner = { [task.id]: { state: "judge-evaluating", currentRound: 2, maxRounds: 10 } };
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
            sessionId: "ws-frontend:panel-claude",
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
test.afterAll(async () => {
  await mock.close();
  await quiet.close();
});

function unmergedRows(count: number) {
  const now = Date.now();
  return Array.from({ length: count }, (_, index) => ({
    id: `unmerged-${index}`,
    workspaceId: index === 0 ? "ws-backend" : "",
    ownerWorkspaceId: "ws-backend",
    repository: "backend-api",
    branch: index === 0 ? "feature/rate-limit" : `fix/a-rather-long-branch-name-that-has-to-wrap-${index}`,
    baseBranch: "master",
    commits: index + 1,
    dirtyCount: index % 2 ? 3 : 0,
    lastActivityMs: now - (index + 1) * 5 * 86400000,
  }));
}

async function mockReadings(page: Page, rows: number) {
  await page.route("**/api/agent-usage/read", (route) => {
    const checkedAt = Date.now();
    return route.fulfill({
      json: ["claude", "codex"].map((provider, i) => ({
        provider,
        checkedAt,
        windows: [
          { label: "5-hour", usedPercent: 12, resetsAt: checkedAt + 3600000, durationMinutes: 300 },
          { label: "Weekly", usedPercent: i ? 34 : 87, resetsAt: checkedAt + 86400000, durationMinutes: 10080 },
        ],
      })),
    });
  });
  await page.route("**/api/git/unmerged-worktrees", (route) =>
    route.fulfill({ json: { rows: unmergedRows(rows), checkedAt: Date.now(), pending: false, failed: 0 } }),
  );
}

const dashboard = (page: Page) => page.locator("section.dashboard");
const region = (page: Page, name: string) => dashboard(page).getByRole("region", { name, exact: true });

async function openSidebarIfDrawer(page: Page) {
  const menu = page.locator(".mobile-hamburger:visible");
  if (await menu.count()) await menu.click();
}
async function showDashboard(page: Page) {
  await openSidebarIfDrawer(page);
  await page.locator(".sidebar").getByRole("button", { name: "Dashboard", exact: true }).click();
  await expect(dashboard(page)).toBeVisible();
}
async function start(page: Page, width: number, height: number, server: Mock = mock, rows = 8) {
  await mockReadings(page, server === mock ? rows : 0);
  await page.setViewportSize({ width, height });
  await openApp(page, server);
}
const setTheme = (page: Page, light: boolean) =>
  page.evaluate((isLight) => {
    if (isLight) document.documentElement.dataset.theme = "light";
    else delete document.documentElement.dataset.theme;
  }, light);

test.describe("phone and tablet", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("every size keeps reachable, unclipped controls", async ({ page }, testInfo) => {
    await start(page, 390, 844);
    await showDashboard(page);
    await expect(region(page, "Usage limits")).toContainText("87% used");
    await expect(region(page, "Needs you")).toContainText("Frontend App · Claude Code");
    await expect(region(page, "Running now")).toContainText("Backend API");
    await expect(region(page, "Running now")).toContainText("R2/10");
    await expect(region(page, "Running now")).toContainText("Upgrade the payment client");
    await expect(region(page, "Ready to review")).toContainText("Infrastructure");
    await expect(region(page, "Unmerged worktrees")).toContainText("1 commit not in master");
    for (const [width, height] of [
      [320, 568],
      [390, 844],
      [844, 390],
      [768, 1024],
      [1024, 768],
      [1280, 800],
    ]) {
      await page.setViewportSize({ width, height });
      for (const light of [false, true]) {
        await setTheme(page, light);
        await dashboard(page).evaluate((el) => (el.scrollTop = 0));
        const problems = await dashboard(page).evaluate((el) => {
          const visible = (node: Element) => node.getClientRects().length > 0;
          return {
            overflow: [el, ...el.querySelectorAll("section, button:not(.mobile-hamburger), header, .strip, .board")]
              .filter((node) => visible(node) && node.scrollWidth > node.clientWidth + 1)
              .map((node) => node.outerHTML.slice(0, 100)),
            small: Array.from(el.querySelectorAll<HTMLElement>("button"))
              .filter((node) => visible(node) && (node.offsetHeight < 44 || node.offsetWidth < 44))
              .map((node) => node.outerHTML.slice(0, 100)),
            tileRows: new Set(Array.from(el.querySelectorAll(".tile"), (node) => node.getBoundingClientRect().top))
              .size,
          };
        });
        expect(problems, `${width}x${height}`).toEqual({ overflow: [], small: [], tileRows: 1 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        await page.screenshot({
          path: testInfo.outputPath(`dashboard-${width}x${height}-${light ? "light" : "dark"}.png`),
        });
      }
      await region(page, "Continue").getByRole("button").last().click({ trial: true });
    }
    assertNoErrors(page);
  });

  test("a tile scrolls to its section and the header opens the drawer", async ({ page }) => {
    await start(page, 390, 700);
    await showDashboard(page);
    await dashboard(page).getByRole("button", { name: "Unmerged: 8" }).click();
    await expect(region(page, "Unmerged worktrees")).toBeFocused();
    await expect(region(page, "Unmerged worktrees").getByRole("heading")).toBeInViewport();
    await dashboard(page).locator(".mobile-hamburger").click();
    await expect(page.locator(".sidebar")).toHaveClass(/sidebar--open/);
    assertNoErrors(page);
  });

  test("coming back restores the scroll position and expanded lists", async ({ page }) => {
    await start(page, 390, 700);
    await showDashboard(page);
    await region(page, "Unmerged worktrees").getByRole("button", { name: "Show 2 more" }).click();
    await dashboard(page).evaluate((el) => (el.scrollTop = 420));
    // Longer than the restore window: nothing moves the page by itself.
    await page.waitForTimeout(2_500);
    expect(await dashboard(page).evaluate((el) => el.scrollTop)).toBe(420);
    await dashboard(page).locator(".mobile-hamburger").click();
    await page.locator('.sidebar .workspace-card[data-workspace-id="ws-frontend"]').click();
    await expect(dashboard(page)).toHaveCount(0);
    await showDashboard(page);
    await expect(region(page, "Unmerged worktrees").getByRole("button", { name: "Show less" })).toBeVisible();
    await expect.poll(() => dashboard(page).evaluate((el) => el.scrollTop)).toBe(420);
    assertNoErrors(page);
  });
});

test("the status strip does not move between quiet and busy data", async ({ page }, testInfo) => {
  const positions = () =>
    dashboard(page)
      .locator(".tile")
      .evaluateAll((tiles) =>
        tiles.map((tile) => {
          const box = tile.getBoundingClientRect();
          return [tile.querySelector(".tile__label")!.textContent, Math.round(box.x), Math.round(box.y), box.width];
        }),
      );
  const headings = () =>
    dashboard(page)
      .locator(".dashboard-section")
      .evaluateAll((all) => all.map((s) => s.ariaLabel));

  await start(page, 1280, 800, quiet);
  await showDashboard(page);
  await expect(dashboard(page).getByRole("button", { name: "Unmerged: 0" })).toBeVisible();
  const empty = [await positions(), await headings()];
  await expect(region(page, "Running now")).toContainText("Nothing is running.");
  await page.screenshot({ path: testInfo.outputPath("dashboard-quiet.png") });

  await page.unrouteAll();
  await mockReadings(page, 8);
  await openApp(page, mock);
  await showDashboard(page);
  await expect(dashboard(page).getByRole("button", { name: "Unmerged: 8" })).toBeVisible();
  expect([await positions(), await headings()]).toEqual(empty);
  expect((await positions()).map(([label]) => label)).toEqual(["Needs you", "To review", "Running", "Unmerged"]);
  assertNoErrors(page);
});

test("the dashboard is a page beside the sidebar and dock, and one click leaves it", async ({ page }, testInfo) => {
  await start(page, 1280, 800);
  const main = page.locator(".workspace-main");
  const button = page.locator(".sidebar").getByRole("button", { name: "Dashboard", exact: true });
  await showDashboard(page);
  await expect(main).toBeHidden();
  await expect(button).toHaveAttribute("aria-current", "page");
  await expect(dashboard(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dashboard(page)).toBeVisible();

  await page.getByRole("button", { name: "Open usage details" }).click();
  await expect(page.locator(".notification-center")).toContainText("Codex");
  await expect(dashboard(page)).toBeVisible();
  await page.reload();
  await showDashboard(page);
  await region(page, "Needs you").getByRole("button").click();
  const alert = page.locator(".notification-center [data-notification-session]:visible").first();
  await expect(alert).toContainText("Frontend App");
  await expect(alert).toBeInViewport({ ratio: 1 });
  await expect(dashboard(page)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("dashboard-with-dock.png"), animations: "disabled" });
  // Jumping to the terminal of the already active workspace leaves too.
  await page.locator(".notification-center").getByRole("button", { name: "Open terminal" }).click();
  await expect(dashboard(page)).toHaveCount(0);
  await page.reload();
  await showDashboard(page);

  // The workspace that is already active is still a way back.
  await page.locator('.sidebar .workspace-card[data-workspace-id="ws-frontend"]').click();
  await expect(dashboard(page)).toHaveCount(0);
  await expect(main).toBeVisible();

  await page.keyboard.press("Control+Shift+H");
  await expect(dashboard(page)).toBeVisible();
  await page.keyboard.press("Control+w");
  await expect(dashboard(page)).toHaveCount(0);

  await showDashboard(page);
  await region(page, "Running now")
    .getByRole("button", { name: /Backend API/ })
    .click();
  await expect(dashboard(page)).toHaveCount(0);
  await expect(page.locator(".sidebar .workspace-card--active")).toHaveAttribute("data-workspace-id", "ws-backend");
  assertNoErrors(page);
});

test("Settings returns to the dashboard; its choices and the startup preference persist", async ({ page }) => {
  await start(page, 1280, 800);
  await showDashboard(page);
  await page.setViewportSize({ width: 1280, height: 500 });
  await page.setViewportSize({ width: 1280, height: 560 });
  await dashboard(page).evaluate((el) => (el.scrollTop = 120));
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: /back to workspace/i }).click();
  await expect.poll(() => dashboard(page).evaluate((el) => el.scrollTop)).toBe(120);
  await page.setViewportSize({ width: 1280, height: 800 });
  await dashboard(page).getByRole("button", { name: "Customize dashboard" }).click();
  const settings = page.getByRole("region", { name: "Settings", exact: true });
  const section = settings.getByRole("region", { name: "Dashboard" });
  await expect(section.getByRole("heading")).toBeInViewport();
  await section.getByLabel("Open dashboard on startup").check();
  await section.getByLabel("Usage limits").uncheck();
  await section.getByLabel("Unmerged worktrees").uncheck();
  await settings.getByRole("button", { name: "Back to workspace" }).click();
  await expect(dashboard(page)).toBeVisible();
  await expect(region(page, "Usage limits")).toHaveCount(0);
  await expect(region(page, "Unmerged worktrees")).toHaveCount(0);
  await expect(dashboard(page).locator(".tile")).toHaveCount(3);

  await page.reload();
  await expect(dashboard(page)).toBeVisible();
  await expect(region(page, "Needs you")).toBeVisible();
  await expect(region(page, "Usage limits")).toHaveCount(0);
  await dashboard(page).getByRole("button", { name: "Customize dashboard" }).click();
  await section.getByRole("button", { name: "Restore dashboard defaults" }).click();
  await settings.getByRole("button", { name: "Back to workspace" }).click();
  await expect(region(page, "Usage limits")).toContainText("34% used");
  await page.reload();
  await expect(page.locator(".workspace-main")).toBeVisible();
  await expect(dashboard(page)).toHaveCount(0);
  assertNoErrors(page);
});

test("states of the unmerged section", async ({ page }, testInfo) => {
  let answer: { status?: number; json: object } = {
    json: { rows: [], checkedAt: null, pending: true, failed: 0 },
  };
  await start(page, 1280, 800);
  await page.route("**/api/git/unmerged-worktrees", (route) => route.fulfill(answer));
  await showDashboard(page);
  const section = region(page, "Unmerged worktrees");
  const shot = (name: string) => page.screenshot({ path: testInfo.outputPath(`dashboard-${name}.png`) });
  await expect(section).toContainText("Checking worktrees…");
  await expect(dashboard(page).getByRole("button", { name: "Unmerged: not checked yet" })).toContainText("–");
  await shot("pending");
  answer = { status: 500, json: { error: "git failed" } };
  await expect(section).toContainText("Could not check worktrees.", { timeout: 10_000 });
  await shot("failed");
  answer = { status: 404, json: { error: "Not found" } };
  await section.getByRole("button", { name: "Retry" }).click();
  await expect(section).toContainText("Not available on this host.");
  await shot("unavailable");
  assertNoErrors(page);
});
