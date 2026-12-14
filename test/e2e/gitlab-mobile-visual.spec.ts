import { expect, test, type Page } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { assertNoErrors, openApp, pickOption } from "./helpers.js";

const title = "Add retry with jitter to invoice sender";
const viewports = [
  { width: 320, height: 568 },
  { width: 390, height: 844 },
  { width: 430, height: 932 },
  { width: 667, height: 375 },
];

async function checkViewport(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  assertNoErrors(page);
}

test.describe("GitLab on mobile screens", () => {
  let inbox: Awaited<ReturnType<typeof startMockServer>>;
  let review: Awaited<ReturnType<typeof startMockServer>>;
  let automation: Awaited<ReturnType<typeof startMockServer>>;

  test.beforeAll(async () => {
    [inbox, review, automation] = await Promise.all([
      startMockServer({ fixture: "gitlab-mr-inbox-rich" }),
      startMockServer({ fixture: "gitlab-mr-review" }),
      startMockServer({
        fixture: "activity-forest",
        patchState: (payload) => {
          const workspace = payload.appState.workspaces.find((item: { id: string }) => item.id === "ws-repo");
          workspace.githubMcpEnabled = true;
          workspace.gitlabMcpEnabled = true;
          payload.appState.settings.integrations.gitlab = {
            ...payload.appState.settings.integrations.gitlab,
            connections: [
              {
                id: "gitlab-automation",
                label: "GitLab automation connection",
                profileId: "default",
                enabled: true,
                hostUrl: "https://gitlab.example.test",
                projectFilters: ["acme/platform"],
              },
            ],
          };
        },
      }),
    ]);
  });
  test.afterAll(async () => {
    await Promise.all([inbox?.close(), review?.close(), automation?.close()]);
  });

  test("workspace settings use the same MCP controls in portrait and landscape", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await openApp(page, automation);
    await page.locator(".mobile-hamburger").click();
    await page.locator('[data-workspace-id="ws-repo"]').last().locator(".workspace-card__action--menu").click();
    await page.getByTitle("Open the workspace editor", { exact: false }).click();
    const dialog = page.locator(".overlay .dialog");
    await expect(dialog.getByRole("heading", { name: "Edit workspace" })).toBeVisible();
    const github = dialog.getByTestId("github-mcp-checkbox");
    const gitlab = dialog.getByTestId("gitlab-mcp-checkbox");
    await expect(github).toBeChecked();
    await expect(gitlab).toBeChecked();
    const labelClass = (checkbox: typeof github) => checkbox.evaluate((item) => item.closest("label")?.className);
    expect(await labelClass(gitlab)).toBe(await labelClass(github));
    for (const viewport of [
      { width: 320, height: 568 },
      { width: 667, height: 375 },
    ]) {
      await page.setViewportSize(viewport);
      await gitlab.scrollIntoViewIfNeeded();
      await expect(gitlab).toBeInViewport();
      await checkViewport(page);
      await page.screenshot({ path: testInfo.outputPath(`workspace-mcp-${viewport.width}.png`) });
    }
    await gitlab.uncheck();
    await expect(gitlab).toBeDisabled();
    await expect(github).toBeChecked();
  });

  test("GitLab issue automation accepts a subgroup project and uses the issue controls on a small phone", async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await openApp(page, automation);
    await page.locator(".mobile-hamburger").click();
    const workspace = page.locator('[data-workspace-id="ws-repo"]').last();
    await workspace.locator(".workspace-card__action--menu").click();
    await page.getByRole("button", { name: /Create automation/i }).click();
    const dialog = page.locator(".automation-dialog");
    await pickOption(dialog.getByLabel("Trigger", { exact: true }), "Event");
    await pickOption(dialog.getByLabel("Source", { exact: true }), "GitLab");
    const passed = dialog.getByRole("checkbox", { name: /^Checks passed/ });
    await passed.check();
    await dialog.getByRole("checkbox", { name: "Issue comment", exact: true }).check();
    await expect(passed).not.toBeChecked();
    await expect(dialog.getByLabel("Role", { exact: true })).toHaveCount(0);
    const repositories = dialog.getByLabel("Repositories", { exact: true });
    await expect(repositories).toHaveAttribute("required", "");
    await repositories.fill("different/project");
    const warning = dialog.getByTestId("automation-unreadable-repositories");
    await expect(warning).toContainText("different/project");
    await repositories.fill("acme/platform/payments");
    await expect(warning).toHaveCount(0);
    await dialog.getByLabel("Labels", { exact: true }).fill("ready, bug");
    await dialog.getByLabel("Name", { exact: true }).fill("Review issue comments");
    await dialog.getByLabel("Prompt", { exact: true }).fill("Read and classify the issue in EVENT.json.");
    const eventContext = dialog.getByRole("region", { name: "Event data example" });
    await expect(eventContext.getByLabel("Example EVENT.json")).toContainText("/-/issues/17");
    for (const viewport of [viewports[0]!, viewports.at(-1)!]) {
      await page.setViewportSize(viewport);
      await repositories.scrollIntoViewIfNeeded();
      await expect(repositories).toBeInViewport();
      await checkViewport(page);
      await page.screenshot({ path: testInfo.outputPath(`automation-issues-${viewport.width}.png`) });
    }

    await page.route("**/api/automation/create", (route) => route.fulfill({ json: { workspaceId: "ws-repo" } }));
    const request = page.waitForRequest(
      (req) => req.method() === "POST" && req.url().endsWith("/api/automation/create"),
    );
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    const {
      definition: { trigger },
    } = (await request).postDataJSON();
    expect(trigger).toMatchObject({
      source: "gitlab",
      kinds: ["issue-new-comment"],
      repositories: ["acme/platform/payments"],
      labels: ["ready", "bug"],
    });
    expect(trigger).not.toHaveProperty("role");
    expect(trigger).not.toHaveProperty("targetBranches");
    assertNoErrors(page);
  });

  for (const viewport of viewports) {
    test(`${viewport.width}×${viewport.height} inbox and review`, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport);
      await openApp(page, inbox);
      await expect(page.getByText(title)).toBeVisible();
      await page.locator(".azure-inbox__tabs-trigger").click();
      await expect(page.getByRole("button", { name: /Waiting on me/ })).toBeVisible();
      await checkViewport(page);
      await page.screenshot({ path: testInfo.outputPath("inbox-tabs.png") });

      await openApp(page, review);
      await expect(page.getByText(title).first()).toBeVisible();
      await checkViewport(page);
      await page.screenshot({ path: testInfo.outputPath("review-summary.png") });

      await page.locator(".review-shell__tabs-trigger").click();
      await page.locator(".review-subtabs .azure-tab", { hasText: /^Pipelines/ }).click();
      const failedJob = page.locator(".pipeline-item", { hasText: "test" }).filter({ hasText: "failed" }).first();
      await failedJob.locator(".pipeline-item__header").click();
      await failedJob.getByRole("button", { name: "Show job log" }).click();
      const log = failedJob.locator(".pipeline-log__text");
      await expect(log).toContainText("expected 3 retries");
      await log.scrollIntoViewIfNeeded();
      await expect(log).toBeInViewport();
      await checkViewport(page);
      await page.screenshot({ path: testInfo.outputPath("review-job-log.png") });

      await page.locator(".review-shell__menu-trigger").click();
      await page.getByRole("button", { name: /Send as review/ }).click();
      const publish = page.getByTestId("gitlab-publish-panel");
      await expect(publish.getByLabel("Comments only")).toBeVisible();
      await expect(publish.getByTestId("gitlab-send-review")).toBeVisible();
      await checkViewport(page);
      await page.screenshot({ path: testInfo.outputPath("send-as-review.png") });
      const submit = publish.getByTestId("gitlab-send-review");
      await submit.scrollIntoViewIfNeeded();
      await expect(submit).toBeInViewport();
      await page.screenshot({ path: testInfo.outputPath("send-as-review-confirm.png") });
    });

    test(`${viewport.width}×${viewport.height} automation uses the shared event and tool controls`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(viewport);
      await openApp(page, automation);
      await page.locator(".mobile-hamburger").click();
      const workspace = page.locator('[data-workspace-id="ws-repo"]').last();
      await workspace.locator(".workspace-card__action--menu").click();
      await page.getByRole("button", { name: /Create automation/i }).click();
      const dialog = page.locator(".automation-dialog");
      await pickOption(dialog.getByLabel("Trigger", { exact: true }), "Event");
      await pickOption(dialog.getByLabel("Source", { exact: true }), "GitLab");
      const passed = dialog.getByRole("checkbox", { name: /^Checks passed/ });
      await passed.check();
      await passed.scrollIntoViewIfNeeded();
      await expect(passed).toBeInViewport();
      await checkViewport(page);
      await page.screenshot({ path: testInfo.outputPath("automation-gitlab-trigger.png") });

      const gitlabTools = dialog.getByTestId("automation-gitlab-tools");
      const githubTools = dialog.getByTestId("automation-github-tools");
      await expect(gitlabTools).toBeDisabled();
      await expect(githubTools).toBeDisabled();
      const classes = await Promise.all(
        [gitlabTools, githubTools].map((checkbox) => checkbox.evaluate((item) => item.closest("label")?.className)),
      );
      expect(classes[0]).toBe(classes[1]);
      await gitlabTools.scrollIntoViewIfNeeded();
      await expect(gitlabTools).toBeInViewport();
      await page.screenshot({ path: testInfo.outputPath("automation-repository-tools.png") });

      await dialog.getByLabel("Name", { exact: true }).fill("Review passing pipelines");
      await dialog.getByLabel("Prompt", { exact: true }).fill("Summarize the event in EVENT.json.");
      await page.route("**/api/automation/create", (route) => route.fulfill({ json: { workspaceId: "ws-repo" } }));
      const request = page.waitForRequest(
        (req) => req.method() === "POST" && req.url().endsWith("/api/automation/create"),
      );
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      expect((await request).postDataJSON()).toMatchObject({
        gitlabMcpEnabled: false,
        definition: { trigger: { source: "gitlab", kinds: expect.arrayContaining(["pr-checks-passed"]) } },
      });
      assertNoErrors(page);
    });
  }
});
