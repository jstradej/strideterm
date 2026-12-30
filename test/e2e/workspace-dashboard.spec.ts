import { test, expect, type Page } from "@playwright/test";
import { loadFixture, startMockServer } from "../mock-server.js";
import { assertNoErrors, openApp } from "./helpers.js";

type Mock = Awaited<ReturnType<typeof startMockServer>>;
let mock: Mock;
let quiet: Mock;
/** Nothing needs anybody and nothing runs; there are only worktrees, readings and recent workspaces. */
let calm: Mock;

test.beforeAll(async () => {
  quiet = await startMockServer({ fixture: "multi-workspace" });
  calm = await startMockServer({
    fixture: "multi-workspace",
    patchState(payload) {
      const fourth = structuredClone(payload.appState.workspaces.at(-1));
      fourth.id = "ws-docs";
      fourth.name = "Documentation site with a rather long workspace name";
      payload.appState.workspaces.push(fourth);
      payload.appState.profiles[0].workspaceIds.push(fourth.id);
      payload.appState.workspaces.forEach((workspace: { lastWorkedAt?: string }, index: number) => {
        workspace.lastWorkedAt = new Date(Date.now() - (index + 1) * 300000).toISOString();
      });
    },
  });
  mock = await startMockServer({
    fixture: "multi-workspace",
    patchState(payload) {
      const now = Date.now();
      const at = new Date(now - 300000).toISOString();
      payload.appState.workspaces.forEach((workspace: { lastWorkedAt?: string }, index: number) => {
        workspace.lastWorkedAt = new Date(now - (index + 1) * 300000).toISOString();
      });
      // So the layout checks below include the "Agent done" chip.
      payload.appState.workspaces[0].lastAgentFinishedAt = new Date(now - 60000).toISOString();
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
  await calm.close();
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
    // One row without the list, as an older host sends it.
    ...(index === 1 ? {} : { latestCommits: [`Add the rate limiter ${index}`, "Cover it with tests"] }),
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
const tile = (page: Page, label: string) => dashboard(page).getByRole("button", { name: new RegExp(`^${label}: `) });
const below = ["Usage limits", "Continue", "Unmerged worktrees"];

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
  await mockReadings(page, server === quiet ? 0 : rows);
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

  test("peeking from a WebView preserves the terminal, draft and native top inset", async ({ page }) => {
    await page.addInitScript(() => {
      window.StridetermViewport = { postMessage() {} };
    });
    await start(page, 390, 760, quiet);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 44 } });
    const picker = page.locator(".mobile-tab-picker__trigger");
    await picker.click();
    await page.locator(".mobile-tab-picker__item", { hasText: "Claude Code" }).click();
    await expect(picker).toContainText("Claude Code");
    const view = await picker.getAttribute("data-view-id");
    const draft = page.locator(".mobile-input-bar__input");
    await draft.fill("unfinished prompt");
    await showDashboard(page);
    const header = dashboard(page).locator("header");
    await expect(header).toContainText("Frontend App");
    expect((await header.boundingBox())!.y).toBeLessThan(5);
    const back = header.getByRole("button", { name: "Back to Frontend App" });
    await back.click();
    await expect(dashboard(page)).toHaveCount(0);
    await expect(picker).toHaveAttribute("data-view-id", view!);
    await expect(draft).toHaveValue("unfinished prompt");
    assertNoErrors(page);
  });

  test("a standalone mobile browser keeps the notch inset", async ({ page }) => {
    await start(page, 390, 760, quiet);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 44 } });
    await showDashboard(page);
    await expect(dashboard(page).locator(".dashboard__top")).toHaveCSS("padding-top", "44px");
    assertNoErrors(page);
  });

  test("Android Back dismisses the drawer and Settings before returning to the active tab", async ({ page }) => {
    await page.addInitScript(() => {
      window.StridetermHost = {
        postMessage(raw) {
          const message = JSON.parse(raw);
          if (message.type === "dashboard-back-state") {
            document.documentElement.dataset.dashboardOpen = String(message.open);
          }
        },
      };
    });
    await start(page, 390, 760, quiet);
    const request = (method: "enableDashboardBack" | "dismissDashboard") =>
      page.evaluate((name) => {
        const host = window as unknown as {
          __stridetermRemote: {
            enableDashboardBack(_challenge: string): boolean;
            dismissDashboard(_challenge: string): boolean;
          };
        };
        const bridge = host.__stridetermRemote;
        const challenge = "x".repeat(22);
        return name === "enableDashboardBack"
          ? bridge.enableDashboardBack(challenge)
          : bridge.dismissDashboard(challenge);
      }, method);
    expect(await request("enableDashboardBack")).toBe(true);
    await showDashboard(page);
    await expect(page.locator("html")).toHaveAttribute("data-dashboard-open", "true");
    await openSidebarIfDrawer(page);
    await expect(page.locator(".sidebar")).toHaveClass(/sidebar--open/);
    expect(await request("dismissDashboard")).toBe(true);
    await expect(page.locator(".sidebar")).not.toHaveClass(/sidebar--open/);
    await expect(dashboard(page)).toBeVisible();
    await dashboard(page).getByRole("button", { name: "Customize dashboard" }).click();
    const settings = page.getByRole("region", { name: "Settings", exact: true });
    await expect(settings).toBeVisible();
    expect(await request("dismissDashboard")).toBe(true);
    await expect(settings).toBeHidden();
    await expect(dashboard(page)).toBeVisible();
    expect(await request("dismissDashboard")).toBe(true);
    await expect(page.locator("html")).toHaveAttribute("data-dashboard-open", "false");
    await expect(page.locator(".workspace-main")).toBeVisible();
    expect(await request("dismissDashboard")).toBe(false);
    assertNoErrors(page);
  });

  test("every size keeps reachable, unclipped controls", async ({ page }, testInfo) => {
    await start(page, 390, 844);
    await showDashboard(page);
    await expect(region(page, "Usage limits")).toContainText("87% used");
    await expect(region(page, "Needs you")).toContainText("Frontend App · Claude Code");
    await tile(page, "To review").click();
    await expect(region(page, "Ready to review")).toContainText("Infrastructure");
    await tile(page, "Running").click();
    await expect(region(page, "Running now")).toContainText("Backend API");
    await expect(region(page, "Running now")).toContainText("R2/10");
    await expect(region(page, "Running now")).toContainText("Upgrade the payment client");
    await expect(region(page, "Unmerged worktrees")).toContainText("1 commit not in master");
    for (const [label, name] of [
      ["Needs you", "needs-open"],
      ["Running", "running-open"],
    ]) {
      await tile(page, label).click();
      await expect(tile(page, label)).toHaveAttribute("aria-expanded", "true");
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
            path: testInfo.outputPath(`dashboard-${name}-${width}x${height}-${light ? "light" : "dark"}.png`),
          });
        }
        await region(page, "Continue").getByRole("button").last().click({ trial: true });
      }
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

  test("a number opens its details under the strip, one at a time", async ({ page }) => {
    await start(page, 390, 700);
    await showDashboard(page);
    await expect(tile(page, "Needs you")).toHaveAttribute("aria-expanded", "true");
    await expect(tile(page, "Unmerged")).not.toHaveAttribute("aria-expanded");
    await tile(page, "To review").click();
    await expect(region(page, "Ready to review")).toContainText("Infrastructure");
    await expect(region(page, "Needs you")).toHaveCount(0);
    await expect(tile(page, "To review")).toHaveAttribute("aria-expanded", "true");
    await expect(tile(page, "To review")).toHaveAttribute("aria-controls", "dashboard-detail");
    await expect(tile(page, "Needs you")).toHaveAttribute("aria-expanded", "false");
    await tile(page, "To review").click();
    await expect(region(page, "Ready to review")).toHaveCount(0);
    await expect(tile(page, "To review")).toHaveAttribute("aria-expanded", "false");

    // Scrolled down, the opened details are brought into view and focus stays on the number.
    await dashboard(page).evaluate((el) => (el.scrollTop = el.scrollHeight));
    await tile(page, "Running").click();
    await expect(region(page, "Running now").getByRole("heading", { level: 2 })).toBeInViewport({ ratio: 1 });
    await expect(tile(page, "Running")).toBeFocused();

    await dashboard(page).locator(".mobile-hamburger").click();
    await page.locator('.sidebar .workspace-card[data-workspace-id="ws-frontend"]').click();
    await expect(dashboard(page)).toHaveCount(0);
    await showDashboard(page);
    await expect(region(page, "Running now")).toBeVisible();
    await expect(region(page, "Needs you")).toHaveCount(0);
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
      .locator(".dashboard-section:not(#dashboard-detail)")
      .evaluateAll((all) => all.map((s) => s.ariaLabel));
  const shots = async (name: string) => {
    for (const light of [false, true]) {
      await setTheme(page, light);
      await page.screenshot({ path: testInfo.outputPath(`dashboard-${name}-${light ? "light" : "dark"}.png`) });
    }
    await setTheme(page, false);
  };

  await start(page, 1280, 800, quiet);
  await showDashboard(page);
  await expect(dashboard(page).getByRole("button", { name: "Unmerged: 0" })).toBeVisible();
  const empty = await positions();
  expect(await headings()).toEqual(below);
  await expect(dashboard(page).locator("#dashboard-detail")).toHaveCount(0);
  await shots("quiet");
  for (const [label, name, text] of [
    ["Needs you", "Needs you", "No requests waiting for you."],
    ["To review", "Ready to review", "No results awaiting review."],
    ["Running", "Running now", "Nothing is running."],
  ]) {
    await tile(page, label).click();
    await expect(region(page, name)).toContainText(text);
  }

  await page.unrouteAll();
  await mockReadings(page, 8);
  await openApp(page, mock);
  await showDashboard(page);
  await expect(dashboard(page).getByRole("button", { name: "Unmerged: 8" })).toBeVisible();
  await expect(region(page, "Needs you")).toContainText("Frontend App · Claude Code");
  await expect(region(page, "Usage limits")).toContainText("87% used");
  expect(await positions()).toEqual(empty);
  expect(await headings()).toEqual(below);
  expect((await positions()).map(([label]) => label)).toEqual(["Needs you", "To review", "Running", "Unmerged"]);
  await shots("needs-open");
  await tile(page, "Running").click();
  await expect(region(page, "Running now")).toContainText("Backend API");
  await page.mouse.move(0, 0);
  await shots("running-open");
  assertNoErrors(page);
});

test("an alert that arrives later changes the number and opens nothing", async ({ page }) => {
  const server = await startMockServer({ fixture: "multi-workspace" });
  try {
    await start(page, 1280, 800, server);
    await showDashboard(page);
    await expect(tile(page, "Needs you")).toHaveAccessibleName("Needs you: 0");
    const top = () => region(page, "Usage limits").evaluate((el) => el.getBoundingClientRect().top);
    const before = await top();
    server.publishAttention("ws-frontend", [
      {
        projectId: "ws-frontend",
        panelId: "panel-claude",
        sessionId: "ws-frontend:panel-claude",
        alertId: "late1",
        kind: "question",
        message: "Which test suite should I run?",
        detail: "hook:PermissionRequest",
        exitCode: null,
        title: "Claude Code",
        tier: 1,
        urgency: "normal",
        at: new Date().toISOString(),
      },
    ]);
    await expect(tile(page, "Needs you")).toHaveAccessibleName("Needs you: 1");
    await expect(region(page, "Needs you")).toHaveCount(0);
    expect(await top()).toBe(before);

    // The next visit opens it, and once it is answered the one after that does not.
    const revisit = async () => {
      await page.locator('.sidebar .workspace-card[data-workspace-id="ws-backend"]').click();
      await expect(dashboard(page)).toHaveCount(0);
      await showDashboard(page);
    };
    await revisit();
    await expect(region(page, "Needs you")).toContainText("Frontend App");
    server.publishAttention("ws-frontend", []);
    await expect(tile(page, "Needs you")).toHaveAccessibleName("Needs you: 0");
    await expect(region(page, "Needs you")).toContainText("No requests waiting for you.");
    await revisit();
    await expect(region(page, "Needs you")).toHaveCount(0);
    assertNoErrors(page);
  } finally {
    // The server waits for the page's sockets, so the page goes first.
    await page.close();
    await server.close();
  }
});

test("Continue says when an agent finished after your last work", async ({ page }) => {
  const mockWithAgent = await startMockServer({
    fixture: "multi-workspace",
    patchState(payload) {
      const [first, second] = payload.appState.workspaces;
      const ago = (minutes: number) => new Date(Date.now() - minutes * 60000).toISOString();
      Object.assign(first, { lastWorkedAt: ago(30), lastAgentFinishedAt: ago(10) });
      Object.assign(second, { lastWorkedAt: ago(10), lastAgentFinishedAt: ago(30) });
    },
  });
  try {
    await start(page, 1440, 900, mockWithAgent);
    await showDashboard(page);
    await expect(region(page, "Continue").getByText(/Agent done/)).toHaveCount(1);
  } finally {
    await page.close();
    await mockWithAgent.close();
  }
});

test("a calm page fills the width from top to bottom", async ({ page }, testInfo) => {
  await start(page, 1440, 900, calm);
  await showDashboard(page);
  const sidebar = 1440 - (await dashboard(page).evaluate((el) => el.clientWidth));
  await page.setViewportSize({ width: 1100 + sidebar, height: 900 });
  await expect(region(page, "Unmerged worktrees").locator("li")).toHaveCount(6);
  await expect(dashboard(page).locator(".reading")).toHaveCount(2);
  await expect(region(page, "Continue").locator("li")).toHaveCount(4);
  await expect(dashboard(page).locator("#dashboard-detail")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("dashboard-calm.png") });
  const boxes = (selector: string) =>
    dashboard(page)
      .locator(selector)
      .evaluateAll((all) =>
        all.map((el) => {
          const box = el.getBoundingClientRect();
          return { left: box.left, right: box.right, top: box.top, height: box.height };
        }),
      );
  const distinct = (values: number[]) => new Set(values.map(Math.round)).size;
  const blocks = await boxes(".strip, .board > .dashboard-section");
  expect(blocks).toHaveLength(4);
  expect([distinct(blocks.map((b) => b.left)), distinct(blocks.map((b) => b.right))]).toEqual([1, 1]);
  expect(distinct((await boxes(".reading")).map((b) => b.top))).toBe(1);
  expect(distinct((await boxes(".continue li")).map((b) => b.top))).toBe(1);
  const rows = await boxes(".unmerged .item");
  expect(Math.max(...rows.map((b) => b.height))).toBeLessThanOrEqual(60);
  for (const part of [".detail", ".chips", ".age"]) {
    expect(distinct((await boxes(`.unmerged ${part}`)).map((b) => b.left)), part).toBe(1);
  }
  // The narrowest table: chips may wrap inside their column, the row stays compact.
  for (const width of [700, 800, 900]) {
    await page.setViewportSize({ width: width + sidebar, height: 900 });
    const narrow = await boxes(".unmerged .item");
    expect(Math.max(...narrow.map((b) => b.height)), `${width}px`).toBeLessThanOrEqual(60);
    await page.screenshot({ path: testInfo.outputPath(`dashboard-calm-${width}.png`), fullPage: true });
  }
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
  await tile(page, "Running").click();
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

test("a row's hover card says what the row does not, inside the window", async ({ page }, testInfo) => {
  await start(page, 1280, 800);
  await showDashboard(page);
  const card = page.getByRole("tooltip");
  const unmergedItems = region(page, "Unmerged worktrees").locator(".item");
  await expect(unmergedItems).toHaveCount(6);
  await expect(dashboard(page).locator(".item[title], .item [title]")).toHaveCount(0);

  const inside = async () => {
    const box = (await card.boundingBox())!;
    const { width, height } = page.viewportSize()!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
  };
  const shots = async (name: string) => {
    for (const light of [false, true]) {
      await setTheme(page, light);
      await page.screenshot({
        path: testInfo.outputPath(`dashboard-card-${name}-${light ? "light" : "dark"}.png`),
      });
    }
    await setTheme(page, false);
  };

  await unmergedItems.first().hover();
  await expect(card).toContainText("Add the rate limiter 0");
  await expect(card).toContainText("Folder");
  await expect(card).toContainText("Opens this workspace");
  await expect(unmergedItems.first()).toHaveAttribute("aria-describedby", (await card.getAttribute("id"))!);
  await inside();
  await shots("unmerged");

  await unmergedItems.nth(1).hover();
  await expect(card).toContainText("No workspace of its own. Opens Backend API.");
  await expect(card).not.toContainText("Latest commits");

  await region(page, "Continue").locator(".item").first().hover();
  await expect(card).toContainText("Folder");
  await expect(card).toContainText("Tabs");
  await inside();
  await shots("continue");

  await region(page, "Needs you").locator(".item").hover();
  await expect(card.getByText("Which test suite should I run?")).toHaveCount(1);
  await expect(card).toContainText("Received");
  await inside();
  await shots("needs");

  // Real keyboard focus, from the last Continue cell on to the first unmerged row.
  await page.mouse.move(0, 0);
  await region(page, "Continue").locator(".item").last().focus();
  await page.keyboard.press("Tab");
  await expect(unmergedItems.first()).toBeFocused();
  await expect(card).toContainText("Add the rate limiter 0");
  await expect(unmergedItems.first()).toHaveAttribute("aria-describedby", (await card.getAttribute("id"))!);
  await page.keyboard.press("Escape");
  await expect(card).toHaveCount(0);
  await expect(dashboard(page)).toBeVisible();

  for (const [width, height] of [
    [1280, 800],
    [800, 600],
  ]) {
    await page.setViewportSize({ width, height });
    await page.mouse.move(0, 0);
    await expect(card).toHaveCount(0);
    await unmergedItems.last().hover();
    await expect(card).toContainText("Latest commits");
    await inside();
  }
  assertNoErrors(page);
});
