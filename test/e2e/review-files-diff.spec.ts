import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

/**
 * Regression test for the Files tab diff render. The earlier layout used
 * display:grid with align-content:start on .review-files-split__right,
 * which collapsed Monaco's flex container to 0 height (the toolbar
 * rendered but the actual diff editor was invisible). This test selects
 * a file and asserts Monaco's body actually has height.
 */
test.describe("Review pane — Files tab diff layout", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({ fixture: "azure-pr-review" });
  });
  test.afterAll(async () => {
    await mock?.close();
  });

  for (const viewport of [
    { name: "desktop", width: 1280, height: 720 },
    { name: "portrait phone", width: 390, height: 844 },
  ]) {
    test(`Monaco diff fills available height on ${viewport.name}`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await openApp(page, mock);

      // Files tab is hidden behind a popover trigger on mobile — open the popover first.
      if (viewport.width <= 768) {
        await page.locator(".review-shell__tabs-trigger").click();
      }
      await page.locator(".review-subtabs .azure-tab", { hasText: /^Files/ }).click();

      // The Files tab renders GitChangeTree; file rows are the leaf rows.
      const firstFile = page.locator(".review-file-tree .gct-node__row:not(.gct-node__row--folder)").first();
      await firstFile.waitFor({ state: "visible", timeout: 5_000 });
      await firstFile.click();

      // Wait for Monaco to mount.
      await page.locator(".review-diff-monaco").waitFor({ state: "visible" });

      const heights = await page.evaluate(() => {
        const right = document.querySelector(".review-files-split__right");
        const monaco = document.querySelector(".review-diff-monaco");
        const body = document.querySelector(".mdp__body");
        return {
          right: Math.round((right as HTMLElement)?.getBoundingClientRect().height ?? 0),
          monaco: Math.round((monaco as HTMLElement)?.getBoundingClientRect().height ?? 0),
          body: Math.round((body as HTMLElement)?.getBoundingClientRect().height ?? 0),
        };
      });

      // The Monaco editor body must have meaningful height — not the
      // collapsed-to-content state where it would render at 0 height.
      expect(heights.body, JSON.stringify(heights)).toBeGreaterThan(100);
      expect(heights.monaco).toBeGreaterThan(heights.body);
      assertNoErrors(page);
    });
  }
});

/**
 * The same layout regression for a GitLab merge request, plus GitLab's native inline threads: a discussion on a
 * removed line is anchored on the original (left) side and one on an added line on the modified (right) side, and the
 * queued inline drafts follow the side they were written on.
 */
test.describe("GitLab review pane — Files tab diff layout", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({ fixture: "gitlab-mr-review" });
  });
  test.afterAll(async () => {
    await mock?.close();
  });

  async function openInvoiceDiff(page: import("@playwright/test").Page, narrow: boolean): Promise<void> {
    await openApp(page, mock);
    if (narrow) await page.locator(".review-shell__tabs-trigger").click();
    await page.locator(".review-subtabs .azure-tab", { hasText: /^Files/ }).click();
    await page
      .locator(".review-file-tree .gct-node__row:not(.gct-node__row--folder)", { hasText: "invoice.ts" })
      .first()
      .click();
    await page.locator(".review-diff-monaco").waitFor({ state: "visible" });
  }

  for (const viewport of [
    { name: "desktop", width: 1280, height: 720 },
    { name: "portrait phone", width: 390, height: 844 },
  ]) {
    test(`Monaco diff fills available height on ${viewport.name}`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await openInvoiceDiff(page, viewport.width <= 768);
      const body = await page.evaluate(() =>
        Math.round((document.querySelector(".mdp__body") as HTMLElement)?.getBoundingClientRect().height ?? 0),
      );
      expect(body).toBeGreaterThan(100);
      assertNoErrors(page);
    });
  }

  test("shows GitLab threads and queued drafts on both sides of a side-by-side diff", async ({ page }) => {
    // Monaco folds a diff narrower than ~900px into the unified view; give the diff room for two panes.
    await page.setViewportSize({ width: 2200, height: 1000 });
    await openInvoiceDiff(page, false);
    await page.getByRole("button", { name: "Side-by-side" }).click();
    const left = page.locator(".review-diff-monaco .original-in-monaco-diff-editor");
    const right = page.locator(".review-diff-monaco .modified-in-monaco-diff-editor");
    await expect(left).toBeVisible();
    await expect(right).toBeVisible();

    // Annotations render in the diff's own column (the review pane places them by side).
    const pane = page.locator(".review-diff-monaco");
    const leftBox = (await left.boundingBox())!;
    const rightBox = (await right.boundingBox())!;
    const resolvedThread = pane.getByText("This import was removed on purpose?");
    const draftOld = pane.getByText("Was this direct call intentionally dropped?");
    const activeThread = pane.getByText("Should the retry count be configurable?");
    const draftNew = pane.getByText("Consider extracting the retry options into a constant.");
    for (const oldSide of [resolvedThread, draftOld]) {
      const box = (await oldSide.boundingBox())!;
      expect(box.x, "old-side annotation sits in the left pane").toBeLessThan(rightBox.x);
      expect(box.x).toBeGreaterThanOrEqual(leftBox.x - 1);
    }
    for (const newSide of [activeThread, draftNew]) {
      const box = (await newSide.boundingBox())!;
      expect(box.x, "new-side annotation sits in the right pane").toBeGreaterThanOrEqual(rightBox.x - 1);
    }
    assertNoErrors(page);
  });
});
