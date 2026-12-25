import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

const project = {
  id: 101,
  name: "payments",
  fullName: "acme/platform/payments",
  webUrl: "https://gitlab.example.test/acme/platform/payments",
  defaultBranch: "main",
  canWrite: true,
};
const issue = {
  provider: "gitlab",
  connectionId: "gl-1",
  projectId: 101,
  project: project.fullName,
  id: 505,
  iid: 5,
  title: "Retry failed payments safely",
  description: "Use a **stable** idempotency key before retrying the charge.",
  state: "opened",
  webUrl: "https://gitlab.example.test/acme/platform/payments/-/work_items/5",
  createdAt: "2026-03-17T10:00:00Z",
  updatedAt: "2026-03-17T10:05:00Z",
  author: "Morgan Lee",
  assignees: [{ id: 77, username: "morgan", name: "Morgan Lee" }],
  labels: ["payments", "bug"],
  confidential: false,
  permissions: { edit: true, comment: true, internalNote: true, assign: true, label: true, close: true, reopen: true },
};
const note = {
  id: 901,
  author: "Morgan Lee",
  body: "I can add an idempotency test.",
  createdAt: "2026-03-17T10:06:00Z",
  system: false,
  internal: false,
};
const viewports = [
  { name: "desktop", width: 1280, height: 720 },
  { name: "phone", width: 390, height: 844 },
  { name: "small phone", width: 320, height: 568 },
  { name: "landscape", width: 667, height: 375 },
];

test.describe("GitLab Issues pane — mocked", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({
      fixture: "gitlab-mr-inbox-rich",
      patchState: (payload) => {
        payload.__gitlabIssues = {
          projects: [project],
          issues: [issue],
          assignees: [{ id: 77, username: "morgan", name: "Morgan Lee" }],
          notes: { "5": [note] },
        };
      },
    });
  });
  test.afterAll(async () => await mock?.close());

  for (const viewport of viewports) {
    test(`finds GitLab issues from the workspace header at ${viewport.name} size`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await openApp(page, mock);
      await page.getByRole("button", { name: "Search files, sessions and issues", exact: true }).click();
      await page.getByRole("group", { name: "Search in", exact: true }).getByRole("button", { name: "GitLab" }).click();
      const input = page.getByLabel("Search GitLab", { exact: true });
      await input.fill("retry failed");
      await input.press("Enter");
      const dialog = page.getByRole("dialog", { name: /^GitLab(?: search results)?$/u });
      const title = dialog.getByRole("button", { name: /Retry failed payments safely/ });
      await expect(title).toBeVisible();
      expect(mock.gitlabIssueRequests.findLast((request) => request.route.endsWith("/search"))?.body).toMatchObject({
        connectionId: "gl-1",
        search: "retry failed",
      });
      expect(
        mock.gitlabIssueRequests.findLast((request) => request.route.endsWith("/search"))?.body,
      ).not.toHaveProperty("projectId");
      await expect(title).toBeInViewport();
      await page.screenshot({
        path: testInfo.outputPath(`gitlab-issue-results-${viewport.width}x${viewport.height}.png`),
      });
      await title.click();
      const detail = dialog.getByRole("article", { name: "GitLab issue detail" });
      await expect(detail.getByRole("heading", { name: issue.title })).toBeVisible();
      await expect(detail.getByText(note.body)).toBeVisible();
      const box = await dialog.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
      expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height + 1);
      await page.screenshot({
        path: testInfo.outputPath(`gitlab-issue-header-${viewport.width}x${viewport.height}.png`),
      });
      await detail.getByRole("button", { name: "Back to issues" }).click();
      await input.fill(issue.webUrl);
      await input.press("Enter");
      await expect(title).toBeVisible();
      expect(mock.gitlabIssueRequests.findLast((request) => request.route.endsWith("/search"))?.body).toMatchObject({
        connectionId: "gl-1",
        ref: issue.webUrl,
      });
      await dialog.locator("summary", { hasText: "Filters" }).click();
      await expect(title).toBeVisible();
      const projectSelect = dialog.getByRole("button", { name: "GitLab project for issues" });
      await expect(projectSelect).toBeEnabled();
      await projectSelect.click();
      await page.getByRole("option", { name: project.fullName }).click();
      await input.fill("#5");
      await input.press("Enter");
      await expect(title).toBeVisible();
      expect(mock.gitlabIssueRequests.findLast((request) => request.route.endsWith("/search"))?.body).toMatchObject({
        connectionId: "gl-1",
        projectId: project.id,
        ref: "#5",
      });
      expect(await dialog.evaluate((panel) => panel.scrollWidth)).toBeLessThanOrEqual(viewport.width);
      await page.screenshot({
        path: testInfo.outputPath(`gitlab-issue-filters-${viewport.width}x${viewport.height}.png`),
      });
      await input.press("Escape");
      await expect(dialog).toHaveCount(0);
      assertNoErrors(page);
    });
  }

  test("restores a recent issue filter and its project after a reload", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openApp(page, mock);
    const issueTab = page.locator(".azure-inbox__tabs").getByRole("button", { name: "Issues", exact: true });
    await issueTab.click();
    const pane = page.getByRole("region", { name: "GitLab issues" });
    const projectSelect = pane.getByRole("button", { name: "GitLab project for issues" });
    await projectSelect.click();
    await page.getByRole("option", { name: project.fullName }).click();
    await expect(pane.getByRole("button", { name: /Retry failed payments safely/ })).toBeVisible();
    await pane.getByRole("textbox", { name: "Filter GitLab issues by labels" }).fill("bug");
    await pane.getByRole("button", { name: "Search issues" }).click();
    await expect(pane.getByRole("button", { name: /Retry failed payments safely/ })).toBeVisible();

    await page.reload();
    await expect(issueTab).toBeVisible();
    await issueTab.click();
    await pane.getByRole("button", { name: "Recent filters" }).click();
    await page.getByRole("option", { name: /acme\/platform\/payments.*bug/ }).click();
    await expect(pane.getByRole("textbox", { name: "Filter GitLab issues by labels" })).toHaveValue("bug");
    await expect(pane.getByRole("button", { name: /Retry failed payments safely/ })).toBeVisible();
    expect(mock.gitlabIssueRequests.findLast((request) => request.route.endsWith("/search"))?.body).toMatchObject({
      projectId: 101,
      labels: ["bug"],
    });
    assertNoErrors(page);
  });

  for (const viewport of viewports) {
    test(`searches and reads issue details at ${viewport.name} size`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await openApp(page, mock);
      await expect(page.getByText("Add retry with jitter to invoice sender").first()).toBeVisible({ timeout: 10_000 });
      if (viewport.width <= 768) await page.locator(".azure-inbox__tabs-trigger").click();
      await page.locator(".azure-inbox__tabs .azure-tab", { hasText: "Issues" }).click();
      const pane = page.getByRole("region", { name: "GitLab issues" });
      await expect(pane).toBeVisible();
      await pane.getByRole("button", { name: "Find projects" }).click();
      const projectSelect = pane.getByRole("button", { name: "GitLab project for issues" });
      await expect(projectSelect).toBeVisible();
      await projectSelect.click();
      await page.getByRole("option", { name: /acme\/platform\/payments/ }).click();

      await expect(pane.getByText("Retry failed payments safely")).toBeVisible();
      await pane.getByRole("searchbox", { name: "Search GitLab issues" }).fill("retry");
      await pane.getByRole("textbox", { name: "Find a GitLab issue by reference" }).fill("#5");
      await pane.getByRole("button", { name: "Search issues" }).click();
      expect(
        mock.gitlabIssueRequests.some((request) => request.route.endsWith("/search") && request.body.ref === "#5"),
      ).toBe(true);
      await pane.locator('button[title="Show details for acme/platform/payments issue #5"]').click();
      const detail = pane.getByRole("article", { name: "GitLab issue detail" });
      await expect(detail).toBeVisible();
      await expect(detail.getByRole("button", { name: "Back to issues" })).toBeInViewport();
      await expect(pane.getByRole("region", { name: "GitLab issue results" })).toHaveCount(0);
      await expect(pane.getByText("I can add an idempotency test.")).toBeVisible();
      await expect(pane.getByText("stable", { exact: true })).toBeVisible();
      await expect(pane.getByRole("link", { name: "Open on GitLab" })).toHaveAttribute("href", issue.webUrl);
      const detailBox = await detail.boundingBox();
      expect(detailBox).not.toBeNull();
      expect(detailBox!.y).toBeLessThan(viewport.height);
      await pane.getByRole("button", { name: "Back to issues" }).click();
      await expect(pane.getByRole("region", { name: "GitLab issue results" })).toBeVisible();
      await expect(pane.getByRole("searchbox", { name: "Search GitLab issues" })).toHaveValue("retry");
      await expect(pane.getByRole("textbox", { name: "Find a GitLab issue by reference" })).toHaveValue("#5");
      await pane.locator('button[title="Show details for acme/platform/payments issue #5"]').click();
      await expect(detail).toBeVisible();

      // Browser/remote sessions can browse and read issue notes; mutations stay desktop-only.
      await expect(pane.getByRole("button", { name: "New issue" })).toHaveCount(0);
      await expect(pane.getByRole("button", { name: "Edit issue" })).toHaveCount(0);
      await expect(pane.getByRole("button", { name: /Close issue/ })).toHaveCount(0);
      await expect(pane.getByRole("button", { name: "Add note" })).toHaveCount(0);
      await expect(pane.locator(".gitlab-issue-attachments")).toHaveCount(0);
      expect(mock.gitlabIssueRequests.some((request) => request.route.endsWith("/projects"))).toBe(true);
      expect(mock.gitlabIssueRequests.some((request) => request.route.endsWith("/search"))).toBe(true);
      expect(mock.gitlabIssueRequests.some((request) => request.route.endsWith("/detail"))).toBe(true);
      if (viewport.width <= 768) {
        const width = await page.evaluate(() => document.documentElement.scrollWidth);
        expect(width).toBeLessThanOrEqual(viewport.width);
      }
      await page.screenshot({
        path: testInfo.outputPath(`gitlab-issues-${viewport.width}x${viewport.height}.png`),
        animations: "disabled",
        fullPage: true,
      });
      assertNoErrors(page);
    });
  }
});
