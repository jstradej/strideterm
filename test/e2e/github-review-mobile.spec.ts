import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

/**
 * Mobile / responsive E2E tests for GitHub PR review.
 *
 * AzureReviewPane is provider-aware (it handles both Azure and GitHub
 * reviews via review.provider on the workspace) — same chrome, same
 * mobile breakpoints. This spec uses the github-pr-review fixture which
 * pre-positions a workspace with review.provider="github" so the same
 * popover triggers we asserted on the Azure side are exercised against
 * GitHub PR data.
 */

test.describe("GitHub Review pane — mocked", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({ fixture: "github-pr-review" });
  });
  test.afterAll(async () => {
    await mock?.close();
  });

  test("loads the GitHub PR detail with title + repo + branch", async ({ page }) => {
    await openApp(page, mock);
    await expect(page.getByText("Mobile-friendly Azure DevOps + GitHub panes")).toBeVisible({ timeout: 10_000 });
    // The branch chip uses the github source ref (no refs/heads/ prefix).
    await expect(page.getByText(/mobilnivzled/)).toBeVisible();
    assertNoErrors(page);
  });

  test("desktop viewport shows Refresh inline (no popover triggers)", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await openApp(page, mock);
    await expect(page.getByText("Mobile-friendly Azure DevOps + GitHub panes")).toBeVisible({ timeout: 10_000 });
    await expect(page.locator(".review-shell__menu-trigger")).toBeHidden();
    await expect(page.locator(".review-shell__tabs-trigger")).toBeHidden();
    await expect(page.getByRole("button", { name: /^Refresh/ })).toBeVisible();
    assertNoErrors(page);
  });

  test("loads remote PR actions and submits an enqueue proposal without confirming it", async ({ page }) => {
    const expectedTarget = { workspaceId: "ws-gh-review", prKey: "github:42" };
    const prepareRequests: unknown[] = [];
    const confirmRequests: unknown[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/review-pr-action/confirm") {
        confirmRequests.push(request.postDataJSON());
      }
    });
    await page.route("**/api/review-pr-action/prepare", async (route) => {
      const body = route.request().postDataJSON();
      prepareRequests.push(body);
      await route.fulfill({
        json: body.action
          ? { proposed: true }
          : {
              snapshot: {
                provider: "github",
                prKey: expectedTarget.prKey,
                connectionId: "github-1",
                repository: "mock-org/strideterm",
                number: 42,
                githubNodeId: "mock-pr-node-42",
                title: "Mobile-friendly Azure DevOps + GitHub panes",
                state: "open",
                isDraft: false,
                autoMerge: false,
                source: { repository: "mock-org/strideterm", branch: "mobilnivzled", sha: "source-sha" },
                target: { repository: "mock-org/strideterm", branch: "main", sha: "target-sha" },
                checks: { state: "success", total: 0, successful: 0, failed: 0, pending: 0, items: [] },
                mergeReadiness: { state: "blocked", reason: "The target branch uses the GitHub merge queue." },
                review: { approvals: 0, changesRequested: 0, requiredApprovals: null },
                supportedActions: ["enqueue_merge"],
              },
            },
      });
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, mock);
    await page.getByRole("button", { name: "Load merge & review options" }).click();
    await expect(page.getByText("The target branch uses the GitHub merge queue.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Merge pull request", exact: true })).toHaveCount(0);

    const proposed = page.waitForResponse("**/api/review-pr-action/prepare");
    await page.getByRole("button", { name: "Add to GitHub merge queue" }).click();
    await proposed;
    expect(prepareRequests).toEqual([expectedTarget, { ...expectedTarget, action: "enqueue_merge" }]);
    expect(confirmRequests).toEqual([]);
    assertNoErrors(page);
  });

  test("offers only configured merge methods and passes the selected method to the proposal", async ({ page }) => {
    const target = { workspaceId: "ws-gh-review", prKey: "github:42" };
    await page.route("**/api/review-pr-action/prepare", async (route) => {
      const body = route.request().postDataJSON();
      await route.fulfill({
        json: body.action
          ? { proposed: true }
          : {
              snapshot: {
                provider: "github",
                prKey: target.prKey,
                connectionId: "github-1",
                repository: "mock-org/strideterm",
                number: 42,
                title: "Mobile-friendly Azure DevOps + GitHub panes",
                state: "open",
                isDraft: false,
                autoMerge: false,
                source: { repository: "mock-org/strideterm", branch: "mobilnivzled", sha: "source-sha" },
                target: { repository: "mock-org/strideterm", branch: "main", sha: "target-sha" },
                checks: { state: "success", total: 0, successful: 0, failed: 0, pending: 0, items: [] },
                mergeReadiness: { state: "ready" },
                mergeMethods: { allowed: ["squash", "rebase"], viewerDefault: "squash" },
                review: { approvals: 0, changesRequested: 0, requiredApprovals: null },
                supportedActions: ["merge"],
              },
            },
      });
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, mock);
    await page.getByRole("button", { name: "Load merge & review options" }).click();
    const method = page.getByRole("button", { name: "GitHub merge method" });
    await expect(method).toContainText("Squash and merge");
    await method.click();
    const methods = page.getByRole("listbox", { name: "GitHub merge method" });
    await expect(methods.getByRole("option", { name: "Merge commit", exact: true })).toHaveCount(0);
    await methods.getByRole("option", { name: "Rebase and merge", exact: true }).click();

    const proposal = page.waitForRequest((request) => request.url().endsWith("/api/review-pr-action/prepare"));
    await page.getByRole("button", { name: "Merge pull request", exact: true }).click();
    expect((await proposal).postDataJSON()).toEqual({ ...target, action: "merge", options: { mergeMethod: "rebase" } });
    assertNoErrors(page);
  });

  test("portrait mobile collapses the GitHub review chrome", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, mock);
    await expect(page.getByText("Mobile-friendly Azure DevOps + GitHub panes")).toBeVisible({ timeout: 10_000 });
    await expect(page.locator(".review-shell__menu-trigger")).toBeVisible();
    await expect(page.locator(".review-shell__tabs-trigger")).toBeVisible();
    assertNoErrors(page);
  });

  test("clicking ⋮ Actions surfaces Refresh + Browser for the GitHub PR", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, mock);
    await expect(page.getByText("Mobile-friendly Azure DevOps + GitHub panes")).toBeVisible({ timeout: 10_000 });
    await page.locator(".review-shell__menu-trigger").click();
    await expect(page.getByRole("button", { name: /^Refresh/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Browser/ })).toBeVisible();
    await page.locator(".review-shell__menu-trigger").click();
    await expect(page.getByRole("button", { name: /^Refresh/ })).toBeHidden();
    assertNoErrors(page);
  });

  test("subtabs popover surfaces Checks and Files for the GitHub PR", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, mock);
    await expect(page.getByText("Mobile-friendly Azure DevOps + GitHub panes")).toBeVisible({ timeout: 10_000 });
    await page.locator(".review-shell__tabs-trigger").click();
    const popover = page.locator(".review-shell--tabs-menu-open .review-subtabs");
    await expect(popover).toBeVisible();
    await expect(popover.getByRole("button", { name: /^Files/ })).toBeVisible();
    await expect(popover.getByRole("button", { name: /^Checks/ })).toBeVisible();
    assertNoErrors(page);
  });
});
