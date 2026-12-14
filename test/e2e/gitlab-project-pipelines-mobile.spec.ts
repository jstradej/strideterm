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
const pipeline = {
  id: 55,
  project_id: 101,
  status: "failed",
  ref: "refs/merge-requests/7/head",
  sha: "a".repeat(40),
  web_url: "https://gitlab.example.test/acme/platform/payments/-/pipelines/55",
  created_at: "2026-03-17T10:00:00Z",
  updated_at: "2026-03-17T10:05:00Z",
};
const job = { id: 88, pipeline_id: 55, name: "unit tests", stage: "test", status: "failed" };
const viewports = [
  { name: "desktop", width: 1280, height: 720 },
  { name: "phone", width: 390, height: 844 },
  { name: "small phone", width: 320, height: 568 },
  { name: "landscape", width: 667, height: 375 },
];

test.describe("GitLab project CI/CD catalogue — mocked", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({
      fixture: "gitlab-mr-inbox-rich",
      patchState: (payload) => {
        payload.__gitlabProjectPipelines = {
          projects: [project],
          pipelines: [pipeline],
          jobs: [job],
          jobLogs: { "88": "line one\njob failed\n" },
        };
      },
    });
  });
  test.afterAll(async () => await mock?.close());

  for (const viewport of viewports) {
    test(`lists the actual project pipeline ref, jobs and log at ${viewport.name} width`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await openApp(page, mock);
      await expect(page.getByText("Add retry with jitter to invoice sender").first()).toBeVisible({ timeout: 10_000 });
      if (viewport.width <= 768) await page.locator(".azure-inbox__tabs-trigger").click();
      await page.locator(".azure-inbox__tabs .azure-tab", { hasText: "CI/CD" }).click();
      const catalog = page.locator(".gitlab-project-pipelines");
      await catalog.getByRole("button", { name: "Find projects" }).click();
      const projectSelect = catalog.getByRole("button", { name: "GitLab project" });
      await expect(projectSelect).toBeVisible();
      await projectSelect.click();
      await page.getByRole("option", { name: /acme\/platform\/payments/ }).click();
      await catalog.getByRole("button", { name: "Refresh" }).click();
      const pipelineRow = catalog.locator('button[title="Show jobs for pipeline #55"]');
      await expect(pipelineRow).toContainText("Pipeline #55");
      await expect(
        catalog.locator(".pipeline-item__time").filter({ hasText: "refs/merge-requests/7/head" }),
      ).toBeVisible();
      if (viewport.width <= 390) {
        const row = catalog.locator(".pipeline-item").first();
        const card = await row.boundingBox();
        const open = await row.getByRole("link", { name: "Open" }).boundingBox();
        expect(card && open && open.x >= card.x && open.x + open.width <= card.x + card.width + 1).toBe(true);
        const labelFits = await pipelineRow.evaluate((element) => element.scrollWidth <= element.clientWidth + 1);
        expect(labelFits).toBe(true);
      }
      await pipelineRow.click();
      await expect(catalog.getByText("unit tests")).toBeVisible();
      await catalog.getByRole("button", { name: "Read log for unit tests" }).click();
      await expect(catalog.getByLabel("GitLab job log")).toContainText("job failed");
      // Project pipeline actions are desktop-only; the remote pane remains read-only.
      await expect(catalog.getByRole("heading", { name: "Run pipeline" })).toHaveCount(0);
      expect(mock.gitlabProjectPipelineRequests.some((request) => request.route.endsWith("/job-log"))).toBe(true);
      if (viewport.width <= 768) {
        const width = await page.evaluate(() => document.documentElement.scrollWidth);
        expect(width).toBeLessThanOrEqual(viewport.width);
      }
      await page.screenshot({
        path: testInfo.outputPath(`gitlab-project-pipelines-${viewport.width}x${viewport.height}.png`),
        animations: "disabled",
        fullPage: true,
      });
      assertNoErrors(page);
    });
  }
});
