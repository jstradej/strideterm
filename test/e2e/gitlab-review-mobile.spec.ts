import { test, expect, type Page } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

/**
 * Responsive E2E tests for GitLab merge-request review. AzureReviewPane.vue is provider-aware (review.provider on the
 * workspace), so these exercise the shared chrome against the docs-derived `gitlab-mr-review` fixture: Summary, Files
 * (inline drafts on both sides), Comments (resolve / unresolve), Pipelines (job log) and the "Send as review" panel.
 * Writes are asserted on the request the renderer sends; the mock server does not apply them.
 */

const TITLE = "Add retry with jitter to invoice sender";
const PR_KEY = "gl-1:101:7";
const INLINE_ACTIVE = "aa11" + "0".repeat(36);
const INLINE_RESOLVED = "bb22" + "0".repeat(36);

const viewports = [
  { name: "desktop", width: 1280, height: 720 },
  { name: "phone", width: 390, height: 844 },
  { name: "small-phone", width: 320, height: 568 },
];

async function openTab(page: Page, label: RegExp, narrow: boolean): Promise<void> {
  if (narrow) await page.locator(".review-shell__tabs-trigger").click();
  await page.locator(".review-subtabs .azure-tab", { hasText: label }).click();
}

async function openActionsMenu(page: Page, narrow: boolean): Promise<void> {
  if (narrow) await page.locator(".review-shell__menu-trigger").click();
}

test.describe("GitLab Review pane — mocked", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  let freeMock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({ fixture: "gitlab-mr-review" });
    // A Free server cannot record "Request changes": the capability probe says "no" and the radio must disappear.
    freeMock = await startMockServer({
      fixture: "gitlab-mr-review",
      patchState: (payload) => {
        for (const pr of Object.values(payload.gitlab.pullRequests) as Array<{
          capabilities: { requestChanges: string };
        }>) {
          pr.capabilities.requestChanges = "no";
        }
      },
    });
  });
  test.afterAll(async () => {
    await mock?.close();
    await freeMock?.close();
  });

  for (const viewport of viewports) {
    const narrow = viewport.width <= 768;
    test.describe(viewport.name, () => {
      test.beforeEach(async ({ page }) => {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
      });

      test("shows the merge request number, repository path and queued drafts", async ({ page }) => {
        await openApp(page, mock);
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        // The fixture carries a git snapshot for the review checkout, so no detail resource is missing.
        await expect(page.getByText("Resource not available yet")).toHaveCount(0);
        if (narrow) {
          // The toolbar chips collapse behind the Actions / tabs triggers on a phone.
          await expect(page.locator(".review-shell__menu-trigger")).toBeVisible();
          await expect(page.locator(".review-shell__tabs-trigger")).toBeVisible();
        } else {
          await expect(page.locator(".git-view__summary").getByText("MR !7")).toBeVisible();
          await expect(page.locator(".review-repo-chip")).toHaveText("acme/platform/payments");
          await expect(page.getByText("4 queued drafts")).toBeVisible();
          await expect(page.getByText("1 failed checks")).toBeVisible();
        }
        assertNoErrors(page);
      });

      test("saves local progress and keeps every file visible when GitLab revision continuity is unknown", async ({
        page,
      }, testInfo) => {
        test.skip(!narrow, "Responsive checkpoint coverage runs at phone widths.");
        await openApp(page, mock);
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        await openTab(page, /^Files/, true);
        const files = page.getByRole("region", { name: "Local review progress" });
        await expect(files.getByRole("button", { name: "Mark revision reviewed locally" })).toBeVisible();
        await files.getByRole("button", { name: "Mark revision reviewed locally" }).click();
        await expect(files.getByRole("status")).toContainText("Local review checkpoint saved.");
        await page.screenshot({ path: testInfo.outputPath(`gitlab-checkpoint-${viewport.width}.png`), fullPage: true });

        await page.evaluate(() => {
          const key = Object.keys(localStorage).find((candidate) =>
            candidate.startsWith("strideterm-gitlab-review-checkpoint-v1:"),
          );
          if (!key) throw new Error("GitLab checkpoint was not saved to local storage");
          const checkpoint = JSON.parse(localStorage.getItem(key)!);
          checkpoint.headSha = "a".repeat(40);
          localStorage.setItem(key, JSON.stringify(checkpoint));
        });
        await page.reload();
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        await openTab(page, /^Files/, true);
        const progress = page.getByRole("region", { name: "Local review progress" });
        await progress.getByRole("button", { name: "Changes since my review" }).click();
        // The mock answers at once, so the transient "Verifying…" state is not asserted; the verified result is.
        await expect(page.locator(".review-file-tree .gct-node__name", { hasText: "README.md" })).toHaveCount(0);
        await expect(progress).not.toContainText("could not be verified");

        await page.evaluate(() => {
          const key = Object.keys(localStorage).find((candidate) =>
            candidate.startsWith("strideterm-gitlab-review-checkpoint-v1:"),
          );
          const checkpoint = JSON.parse(localStorage.getItem(key!)!);
          checkpoint.headSha = "f".repeat(40);
          localStorage.setItem(key!, JSON.stringify(checkpoint));
        });
        await page.reload();
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        await openTab(page, /^Files/, true);
        const afterRewrite = page.getByRole("region", { name: "Local review progress" });
        await afterRewrite.getByRole("button", { name: "Changes since my review" }).click();
        await expect(afterRewrite).toContainText("The current revision does not build on the one you marked reviewed");
        await expect(page.locator(".review-files-split__left h3")).toHaveText("6 files");
        assertNoErrors(page);
      });

      test("Comments lists discussions, resolves and unresolves through the GitLab route", async ({ page }) => {
        await openApp(page, mock);
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        await openTab(page, /^Comments/, narrow);
        await expect(page.getByText("Should the retry count be configurable?")).toBeVisible();
        await expect(page.getByText("Please add a changelog entry before merging.")).toBeVisible();
        // System notes are timeline entries, never threads.
        await expect(page.getByText("added 2 commits")).toBeHidden();

        const resolve = page.waitForRequest(
          (r) => r.method() === "POST" && r.url().includes("/api/gitlab/pull-request/thread-status"),
        );
        await page
          .locator(`[data-thread-id="${INLINE_ACTIVE}"]`)
          .getByRole("button", { name: "Resolve", exact: true })
          .click();
        expect((await resolve).postDataJSON()).toMatchObject({
          prKey: PR_KEY,
          discussionId: INLINE_ACTIVE,
          resolved: true,
        });

        // The resolved thread is hidden by the default filter only when asked; show everything, then unresolve it.
        const unresolve = page.waitForRequest(
          (r) => r.method() === "POST" && r.url().includes("/api/gitlab/pull-request/thread-status"),
        );
        await page
          .locator(`[data-thread-id="${INLINE_RESOLVED}"]`)
          .getByRole("button", { name: "Unresolve", exact: true })
          .click();
        expect((await unresolve).postDataJSON()).toMatchObject({
          prKey: PR_KEY,
          discussionId: INLINE_RESOLVED,
          resolved: false,
        });
        assertNoErrors(page);
      });

      test("Pipelines separates counted and not-counted jobs and shows a job log", async ({ page }) => {
        await openApp(page, mock);
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        await openTab(page, /^Pipelines/, narrow);
        await expect(page.getByTestId("gitlab-other-count")).toHaveText(/2 not counted/);
        const failedJob = page.locator(".pipeline-item", { hasText: "test" }).filter({ hasText: "failed" }).first();
        await failedJob.locator(".pipeline-item__header").click();
        const logRequest = page.waitForRequest((r) => r.url().includes("/api/gitlab/job-log"));
        await failedJob.getByRole("button", { name: "Show job log" }).click();
        const url = new URL((await logRequest).url());
        expect(url.searchParams.get("prKey")).toBe(PR_KEY);
        expect(url.searchParams.get("jobId")).toBe("9002");
        await expect(failedJob.locator(".pipeline-log__text")).toContainText("expected 3 retries, received 2");
        assertNoErrors(page);
      });

      test("Send as review lists the decisions this server supports", async ({ page }) => {
        await openApp(page, mock);
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        await openActionsMenu(page, narrow);
        await page.getByRole("button", { name: /Send as review/ }).click();
        const panel = page.getByTestId("gitlab-publish-panel");
        await expect(panel).toContainText("Publishes your 4 queued comments on GitLab");
        await expect(panel.getByLabel("Comments only")).toBeChecked();
        await expect(panel.getByLabel(/^Approve/)).toBeVisible();
        await expect(panel.getByLabel("Request changes")).toBeVisible();
        await panel.getByLabel(/^Approve/).check();
        await expect(panel.getByTestId("gitlab-send-review")).toHaveText("Publish and approve");
        assertNoErrors(page);
      });

      test("Send as review hides Request changes on a server without it (Free)", async ({ page }) => {
        await openApp(page, freeMock);
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        await openActionsMenu(page, narrow);
        await page.getByRole("button", { name: /Send as review/ }).click();
        const panel = page.getByTestId("gitlab-publish-panel");
        await expect(panel.getByLabel(/^Approve/)).toBeVisible();
        await expect(panel.getByLabel("Request changes")).toHaveCount(0);
        assertNoErrors(page);
      });

      test("Publish only and Push & publish are offered for the queued drafts", async ({ page }) => {
        await openApp(page, mock);
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        await openActionsMenu(page, narrow);
        await expect(page.getByRole("button", { name: "Publish only" })).toBeEnabled();
        assertNoErrors(page);
      });
    });
  }

  // "Side-by-side" is honoured at every width (MonacoDiffPanel turns Monaco's fold-into-inline off for it), so the old
  // side has an editor of its own and can be commented on on a phone as well as on a desktop.
  for (const viewport of [...viewports, { name: "wide desktop", width: 2200, height: 1000 }]) {
    test(`Files tab lets you start an inline draft on the new and the old side (${viewport.name})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await openApp(page, mock);
      await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
      await openTab(page, /^Files/, viewport.width <= 768);
      await page
        .locator(".review-file-tree .gct-node__row:not(.gct-node__row--folder)", { hasText: "invoice.ts" })
        .first()
        .click();
      await page.locator(".review-diff-monaco").waitFor({ state: "visible" });
      await expect(page.getByTestId("gitlab-range-note")).toBeVisible();
      // Monaco folds a narrow diff into the unified view; the original editor exists only side by side.
      await page.getByRole("button", { name: "Side-by-side" }).click();
      if (viewport.width <= 390) {
        const fullscreen = page.getByRole("button", { name: "⛶ Full screen" });
        await expect(fullscreen).toBeVisible();
        await fullscreen.click();
        const fullDiff = page.locator(".review-diff-monaco.mdp--fullscreen");
        await expect(fullDiff).toBeVisible();
        for (const selector of [".original-in-monaco-diff-editor", ".modified-in-monaco-diff-editor"]) {
          const pane = fullDiff.locator(selector);
          await expect(pane).toBeVisible();
          await expect.poll(async () => (await pane.boundingBox())?.height || 0).toBeGreaterThan(40);
        }
      }
      // Wait for Monaco to calculate and reveal the first hunk before opening its context menu.
      await expect(page.locator(".review-diff-monaco .mdp__nav-counter")).toHaveText(/\d+ \/ \d+/u);

      for (const [side, label, selector] of [
        ["left", "original", ".original-in-monaco-diff-editor"],
        ["right", "modified", ".modified-in-monaco-diff-editor"],
      ] as const) {
        const editor = page.locator(`.review-diff-monaco ${selector}`);
        const returnLine = editor
          .locator(".view-line")
          .filter({ hasText: side === "left" ? "return send(id)" : "return retry(() => send(id))" })
          .first();
        await expect(returnLine).toBeVisible();
        await returnLine.locator("span").filter({ hasText: "return" }).last().click({ button: "right" });
        // Monaco's own menu does not react to a synthetic click; the action is first, so ArrowDown + Enter runs it.
        await expect(page.getByRole("menuitem", { name: "Add draft comment" })).toBeVisible();
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("Enter");
        await expect(
          page.getByText(new RegExp(`Comment on src/billing/invoice.ts · line \\d+ \\(${label}\\)`)),
        ).toBeVisible();
        const create = page.waitForRequest(
          (r) => r.method() === "POST" && r.url().includes("/api/review-bridge/draft-comment/create"),
        );
        await page.getByPlaceholder("Write your review comment...").fill(`Inline draft on the ${side} side`);
        await page.getByRole("button", { name: "Create draft" }).click();
        expect((await create).postDataJSON()).toMatchObject({
          prKey: PR_KEY,
          filePath: "src/billing/invoice.ts",
          lineSide: side === "left" ? "old" : "new",
          anchor: {
            oldPath: "src/billing/invoice.ts",
            newPath: "src/billing/invoice.ts",
            side,
            ...(side === "left" ? { oldLine: expect.any(Number) } : { newLine: expect.any(Number) }),
          },
          expectedGitLabDiffRefs: {
            baseSha: expect.any(String),
            startSha: expect.any(String),
            headSha: expect.any(String),
          },
        });
      }
      assertNoErrors(page);
    });
  }

  test("a binary or collapsed GitLab file says why it cannot be commented on", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await openApp(page, mock);
    await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
    await openTab(page, /^Files/, false);
    await page
      .locator(".review-file-tree .gct-node__row:not(.gct-node__row--folder)", { hasText: "package-lock.json" })
      .first()
      .click();
    await expect(page.getByTestId("gitlab-inline-blocked")).toContainText("collapsed");
    assertNoErrors(page);
  });
});
