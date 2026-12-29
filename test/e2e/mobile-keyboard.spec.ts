import { expect, test, type Locator, type Page } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { assertNoErrors, openApp } from "./helpers.js";

test.use({ hasTouch: true, isMobile: true });
let mock: Awaited<ReturnType<typeof startMockServer>>;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.StridetermHost = { postMessage() {} };
    window.StridetermViewport = { postMessage() {} };
  });
});

test.afterEach(async ({ page }) => {
  await page.close();
  await mock?.close();
});

async function open(page: Page, fixture = "multi-workspace") {
  mock = await startMockServer({ fixture, fileContents: { ".strideterm/tasks/task-001/TASK.md": "Test task" } });
  await openApp(page, mock);
}

async function keyboard(page: Page, bottom: number) {
  await page.evaluate((bottom) => {
    window.__stridetermViewport!.update({ width: window.innerWidth, height: window.innerHeight, bottom });
  }, bottom);
}

async function expectAboveKeyboard(field: Locator, limit: number) {
  // A bounding box can be inside the viewport but clipped by a nested scroller.
  await expect
    .poll(() =>
      field.evaluate((el, limit) => {
        const rect = el.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        return {
          top: rect.top >= 0 && el.contains(document.elementFromPoint(x, rect.top + 2)),
          bottom: rect.bottom <= limit && el.contains(document.elementFromPoint(x, rect.bottom - 2)),
        };
      }, limit),
    )
    .toEqual({ top: true, bottom: true });
}

for (const { width, height, bottom } of [
  { width: 375, height: 738, bottom: 394 },
  { width: 844, height: 390, bottom: 224 },
]) {
  test.describe(`Mobile typing at ${width} × ${height}`, () => {
    test("keeps the active note visible and restores the other sections", async ({ page }) => {
      await page.setViewportSize({ width, height });
      await open(page);
      await page.locator('[data-role="notification-bell"]:visible').tap();
      await page.getByRole("button", { name: "Notes", exact: true }).tap();
      await page.getByRole("button", { name: "New note for all workspaces" }).tap();
      const field = page.locator("[data-note-editor]").first();
      await field.focus();
      await keyboard(page, bottom);
      await expectAboveKeyboard(field, height - bottom);
      await keyboard(page, 0);
      await expect(page.locator(".sidebar-notes__section--workspace")).toBeVisible();
      assertNoErrors(page);
    });

    test("keeps session search and scrollable results above the keyboard", async ({ page }) => {
      await page.setViewportSize({ width, height });
      await open(page);
      // This workspace has no folder, so the header button opens Sessions directly.
      await page.getByRole("button", { name: /^Search files/ }).tap();
      const input = page.getByRole("combobox", { name: "Search workspaces and tabs" });
      await expect(input).toBeFocused();
      const inputTop = () => input.evaluate((el) => el.getBoundingClientRect().top);
      const top = await inputTop();
      expect(await page.locator(".navigator").evaluate((el) => el.getBoundingClientRect().top)).toBe(8);
      await keyboard(page, bottom);
      const results = page.locator(".navigator__results");
      await expect
        .poll(() => results.evaluate((el) => el.getBoundingClientRect().bottom))
        .toBeLessThanOrEqual(height - bottom);
      await expect.poll(() => results.evaluate((el) => el.clientHeight)).toBeGreaterThan(35);
      expect(await inputTop()).toBe(top);
      await keyboard(page, 0);
      await expect(page.locator("html")).not.toHaveClass(/mobile-keyboard-open/);
      expect(await inputTop()).toBe(top);
      assertNoErrors(page);
    });

    test("keeps the task assignment visible in a long form", async ({ page }) => {
      await open(page);
      await page.locator("button[title^='Create a task workspace']").click();
      await page.setViewportSize({ width, height });
      const field = page.getByPlaceholder("Describe the task for the Worker agent");
      await field.fill("Task description");
      await keyboard(page, bottom);
      await expectAboveKeyboard(field, height - bottom);
      await keyboard(page, 0);
      await expect(field).toHaveValue("Task description");
      assertNoErrors(page);
    });

    test("keeps the automation prompt in view", async ({ page }) => {
      await page.setViewportSize({ width, height });
      await open(page, "activity-forest");
      await page.locator(".mobile-hamburger").tap();
      await page.locator('[data-workspace-id="ws-repo"]').last().locator(".workspace-card__action--menu").tap();
      await page.getByRole("button", { name: /Create automation/i }).tap();
      const field = page.getByLabel("Prompt", { exact: true });
      await field.fill("Check the repository");
      await keyboard(page, bottom);
      await expectAboveKeyboard(field, height - bottom);
      await keyboard(page, 0);
      await expect(field).toHaveValue("Check the repository");
      assertNoErrors(page);
    });

    test("keeps a review comment draft visible", async ({ page }) => {
      await page.setViewportSize({ width, height });
      await open(page, "gitlab-mr-review");
      const trigger = page.locator(".review-shell__tabs-trigger");
      await expect(page.getByText("Add retry with jitter to invoice sender").first()).toBeVisible();
      if (await trigger.isVisible()) await trigger.click();
      await page.locator(".review-subtabs .azure-tab", { hasText: /^Comments/ }).click();
      await page.getByRole("button", { name: "New comment", exact: true }).click();
      const field = page.getByPlaceholder("Write your review comment...");
      await field.fill("Local draft");
      await keyboard(page, bottom);
      await expectAboveKeyboard(field, height - bottom);
      await keyboard(page, 0);
      await expect(field).toHaveValue("Local draft");
      assertNoErrors(page);
    });

    test("keeps both task brief editors usable", async ({ page }) => {
      await open(page, "task-workspace");
      await page.locator('.tab[data-view-id="task-dashboard:panel-dashboard"]').click();
      await page.setViewportSize({ width, height });
      const field = page.getByLabel("What should the Worker do?");
      await field.focus();
      await keyboard(page, bottom);
      await expectAboveKeyboard(field, height - bottom);
      await keyboard(page, 0);
      await page.getByRole("button", { name: "Assignment", exact: true }).tap();
      const editor = page.locator(".td__editor-wrap .monaco-editor");
      await expect(editor).toBeVisible();
      await page.locator(".mobile-keyboard-btn").tap();
      await keyboard(page, bottom);
      await expect
        .poll(() => editor.evaluate((el) => el.getBoundingClientRect().bottom))
        .toBeLessThanOrEqual(height - bottom);
      await expect.poll(() => editor.evaluate((el) => el.clientHeight)).toBeGreaterThan(50);
      assertNoErrors(page);
    });
  });
}
