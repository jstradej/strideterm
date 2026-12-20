import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

/**
 * Responsive E2E tests for the GitLab merge-request inbox. InboxPane.vue is provider-aware, so the GitLab inbox
 * shares the .azure-inbox / .azure-pr-row chrome with Azure DevOps and GitHub; what differs here is the vocabulary
 * (MR, "!iid"), the default "Needs attention" tab, subgroup paths, unresolved-discussion counts and the connection
 * dialog. Data comes from the docs-derived `gitlab-mr-inbox-rich` fixture (no live GitLab).
 */

const REVIEW_TITLE = "Add retry with jitter to invoice sender";
const MINE_TITLE = "Rework checkout address form";

const viewports = [
  { name: "desktop", width: 1280, height: 720 },
  { name: "phone", width: 390, height: 844 },
];

test.describe("GitLab Inbox — mocked", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  let hostsMock: Awaited<ReturnType<typeof startMockServer>>;
  let wizardMock: Awaited<ReturnType<typeof startMockServer>>;
  let auditMock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({ fixture: "gitlab-mr-inbox-rich" });
    // The two connections sit on different hosts, so a full link can pick one.
    hostsMock = await startMockServer({
      fixture: "gitlab-mr-inbox-rich",
      patchState: (payload) => {
        payload.gitlab.connections[1].hostUrl = "https://gitlab.com";
      },
    });
    // Activity Log rows: a long project path and a failed write must stay readable on a phone.
    auditMock = await startMockServer({
      fixture: "gitlab-mr-inbox-rich",
      patchState: (payload) => {
        payload.__auditEntries = [
          {
            id: "a1",
            timestamp: "2026-12-06T10:00:00.000Z",
            operation: "approveMergeRequest",
            category: "write",
            resourceType: "merge_request",
            projectPath: "acme/platform/infrastructure/kubernetes/clusters/production/observability",
            success: true,
            statusCode: 201,
            durationMs: 120,
            userInitiated: true,
            method: "POST",
          },
          {
            id: "a2",
            timestamp: "2026-12-06T10:01:00.000Z",
            operation: "listMergeRequests",
            category: "read",
            resourceType: "merge_request",
            projectPath: "acme/web/storefront",
            success: false,
            statusCode: 403,
            errorMessage: "insufficient_scope",
            durationMs: 80,
            userInitiated: false,
            method: "GET",
          },
        ];
      },
    });
    // A project list the server reports as cut short (searchable).
    wizardMock = await startMockServer({
      fixture: "gitlab-mr-inbox-rich",
      patchState: (payload) => {
        payload.__gitlabQuickFix = {
          partial: true,
          repositories: [
            {
              id: 101,
              name: "payments",
              fullName: "acme/platform/payments",
              remoteUrl: "https://gitlab.example.test/acme/platform/payments.git",
              defaultBranch: "main",
            },
            {
              id: 102,
              name: "ledger",
              fullName: "acme/finance/ledger",
              remoteUrl: "https://gitlab.example.test/acme/finance/ledger.git",
              defaultBranch: "main",
            },
          ],
        };
      },
    });
  });
  test.afterAll(async () => {
    await mock?.close();
    await hostsMock?.close();
    await wizardMock?.close();
    await auditMock?.close();
  });

  test.beforeEach(async ({ page }) => {
    // Keep the fixture's rows visible before the inbox folds 30-day-old activity.
    await page.clock.setFixedTime(new Date("2026-12-07T10:00:00Z"));
  });

  for (const viewport of viewports) {
    test.describe(viewport.name, () => {
      test.beforeEach(async ({ page }) => {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
      });

      test("opens on Needs attention and lists merge requests with !iid", async ({ page }) => {
        await openApp(page, mock);
        await expect(page.getByText(REVIEW_TITLE)).toBeVisible({ timeout: 10_000 });
        await expect(page.getByText(MINE_TITLE)).toBeVisible();
        // GitLab numbers merge requests "!iid", not "#iid".
        await expect(page.locator(".azure-pr-row", { hasText: REVIEW_TITLE }).locator(".azure-pr-row__id")).toHaveText(
          "!7",
        );
        // The draft MR has no attention reason, so it is not in the default tab (it is under All).
        await expect(page.getByText("Migrate invoices to the new ledger")).toBeHidden();
        assertNoErrors(page);
      });

      test("keeps following desktop-only while the responsive Open by reference form stays usable", async ({
        page,
      }) => {
        await openApp(page, hostsMock);
        const reference = page.getByLabel("Merge request link or group/project!iid");
        await reference.fill("https://gitlab.com/acme/platform/payments/-/merge_requests/7");
        await expect(page.getByRole("button", { name: "Follow MR" })).toBeHidden();
        await expect(page.getByRole("button", { name: "Open", exact: true })).toBeEnabled();
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow).toBeLessThanOrEqual(1);
        assertNoErrors(page);
      });

      test("All tab shows draft, conflict and long-path rows without breaking the layout", async ({ page }) => {
        await openApp(page, mock);
        await expect(page.getByText(REVIEW_TITLE)).toBeVisible({ timeout: 10_000 });
        if (viewport.width <= 768) {
          await page.locator(".azure-inbox__tabs-trigger").click();
          await page
            .locator(".azure-inbox--tabs-menu-open .azure-inbox__toolbar")
            .getByRole("button", { name: /^All/ })
            .click();
        } else {
          await page.getByRole("button", { name: /^All/ }).first().click();
        }
        const draftRow = page.locator(".azure-pr-row", { hasText: "Migrate invoices to the new ledger" });
        await expect(draftRow).toBeVisible();
        await expect(draftRow.locator(".azure-pr-row__chip--draft")).toHaveText("Draft");
        await expect(
          page.locator(".azure-pr-row", { hasText: "Handle SEPA mandate expiry (from fork)" }),
        ).toBeVisible();
        const longRow = page.locator(".azure-pr-row", { hasText: "Roll out the OpenTelemetry collector" });
        await expect(longRow).toBeVisible();
        // No horizontal overflow of the page from the long project path / branch name.
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow).toBeLessThanOrEqual(1);
        assertNoErrors(page);
      });

      test("expanding a row shows reference, merge state, unresolved discussions and reviewers", async ({ page }) => {
        await openApp(page, mock);
        const row = page.locator(".azure-pr-row", { hasText: REVIEW_TITLE });
        await expect(row).toBeVisible({ timeout: 10_000 });
        await expect(row.getByTestId("unresolved-count")).toHaveText(/3/);
        await row.getByRole("button", { name: "Show merge request details" }).click();
        const details = row.locator(".azure-pr-row__details");
        await expect(details).toBeVisible();
        await expect(details).toContainText("Retries the invoice sender");
        await expect(details).toContainText("Pipeline must succeed");
        await expect(details).toContainText("3 unresolved");
        await expect(details).toContainText("Bob Example");
        await row.getByRole("button", { name: "Hide merge request details" }).click();
        await expect(details).toBeHidden();
        assertNoErrors(page);
      });

      test("Review asks the GitLab route (not Azure or GitHub) to open the merge request", async ({ page }) => {
        await openApp(page, mock);
        const row = page.locator(".azure-pr-row", { hasText: REVIEW_TITLE });
        await expect(row).toBeVisible({ timeout: 10_000 });
        const request = page.waitForRequest(
          (r) => r.method() === "POST" && r.url().includes("/api/gitlab/pull-request/open"),
        );
        await row.getByRole("button", { name: "Review", exact: true }).click();
        expect((await request).postDataJSON()).toMatchObject({ prKey: "gl-1:101:7" });
        assertNoErrors(page);
      });

      test("Waiting on me opens a GitLab review with the merge request reference", async ({ page }) => {
        await openApp(page, mock);
        await expect(page.getByText(REVIEW_TITLE)).toBeVisible();
        if (viewport.width <= 768) await page.locator(".azure-inbox__tabs-trigger").click();
        await page.getByRole("button", { name: "Waiting on me", exact: true }).click();
        const waiting = page.getByRole("region", { name: "Waiting on me" });
        const row = waiting.getByRole("listitem").filter({ hasText: `!7 ${REVIEW_TITLE}` });
        await expect(row).toContainText("Review requested");
        await expect(row.getByRole("link", { name: "Open on GitLab" })).toHaveAttribute(
          "href",
          "https://gitlab.example.test/acme/platform/backend/payments-service/-/merge_requests/7",
        );
        const request = page.waitForRequest(
          (r) => r.method() === "POST" && r.url().includes("/api/gitlab/pull-request/open"),
        );
        await row.getByRole("button", { name: "Open review" }).click();
        expect((await request).postDataJSON()).toMatchObject({ prKey: "gl-1:101:7" });
        assertNoErrors(page);
      });

      test("opens the connection dialog on a remote client with the GitLab fields", async ({ page }) => {
        await openApp(page, mock);
        await expect(page.getByText(REVIEW_TITLE)).toBeVisible({ timeout: 10_000 });
        if (viewport.width <= 768) await page.locator(".azure-inbox__menu-trigger").click();
        await page.getByRole("button", { name: /Add connection/ }).click();
        const dialog = page.locator(".dialog");
        await expect(dialog.getByText("Host URL")).toBeVisible();
        await expect(dialog.getByPlaceholder("https://gitlab.com")).toBeVisible();
        await expect(dialog.getByText("read_api", { exact: false }).first()).toBeVisible();
        assertNoErrors(page);
      });
    });
  }

  test("phone viewport collapses the chrome into popover triggers and stacks the row actions", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, mock);
    await expect(page.getByText(REVIEW_TITLE)).toBeVisible({ timeout: 10_000 });
    await expect(page.locator(".azure-inbox__tabs-trigger")).toBeVisible();
    await expect(page.locator(".azure-inbox__menu-trigger")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Refresh/ })).toBeHidden();
    const firstRow = page.locator(".azure-pr-row").first();
    expect(await firstRow.evaluate((el) => getComputedStyle(el).flexDirection)).toBe("column");
    assertNoErrors(page);
  });

  test("desktop viewport shows tabs and actions inline", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await openApp(page, mock);
    await expect(page.locator(".azure-inbox__tabs-trigger")).toBeHidden();
    await expect(page.locator(".azure-inbox__menu-trigger")).toBeHidden();
    await expect(page.getByRole("button", { name: /^Refresh/ })).toBeVisible();
    await expect(page.getByRole("search", { name: "Open a merge request by link or reference" })).toBeVisible();
    assertNoErrors(page);
  });

  test("My MRs tab keeps only the merge requests you authored", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, mock);
    await expect(page.getByText(REVIEW_TITLE)).toBeVisible({ timeout: 10_000 });
    await page.locator(".azure-inbox__tabs-trigger").click();
    const popover = page.locator(".azure-inbox--tabs-menu-open .azure-inbox__toolbar");
    await popover.getByRole("button", { name: /^My MRs/ }).click();
    await expect(page.getByText(MINE_TITLE)).toBeVisible();
    await expect(page.getByText(REVIEW_TITLE)).toBeHidden();
    assertNoErrors(page);
  });

  test("Connections tab shows the server version, plan and token facts for Ultimate and Free servers", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await openApp(page, mock);
    await expect(page.getByText(REVIEW_TITLE)).toBeVisible({ timeout: 10_000 });
    await page
      .getByRole("button", { name: /^Connections/ })
      .first()
      .click();
    const facts = page.getByTestId("gitlab-connection-facts");
    await expect(facts).toHaveCount(2);
    await expect(facts.first()).toContainText("GitLab 18.1.1 (Enterprise)");
    await expect(facts.nth(1)).toContainText("GitLab 17.4.2 (Community)");
    await expect(facts.first()).toContainText("api, read_repository, write_repository");
    assertNoErrors(page);
  });
  for (const viewport of viewports) {
    const narrow = viewport.width <= 768;
    test.describe(`${viewport.name} — flows`, () => {
      test.beforeEach(async ({ page }) => {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
      });

      test("the open-by-link form is not covered by the chrome and asks which connection when the host is shared", async ({
        page,
      }) => {
        await openApp(page, mock);
        await expect(page.getByText(REVIEW_TITLE)).toBeVisible({ timeout: 10_000 });
        const input = page.getByRole("textbox", { name: "Merge request link or group/project!iid" });
        await expect(input).toBeVisible();
        if (narrow) {
          const trigger = await page.locator(".azure-inbox__tabs-trigger").boundingBox();
          const field = await input.boundingBox();
          expect(field!.y).toBeGreaterThanOrEqual(trigger!.y + trigger!.height);
        }
        // Both connections of this fixture are on one host: a link cannot pick one, so Open waits for the choice.
        await input.fill("https://gitlab.example.test/acme/platform/payments/-/merge_requests/7");
        await expect(page.getByRole("button", { name: "Open", exact: true })).toBeDisabled();
        await expect(page.getByTestId("open-ref-connection")).toBeVisible();
        assertNoErrors(page);
      });

      test("the repository filter chips stay inside the row for a very long subgroup path", async ({ page }) => {
        await openApp(page, mock);
        await expect(page.getByText(REVIEW_TITLE)).toBeVisible({ timeout: 10_000 });
        const overflowing = await page.evaluate(() =>
          Array.from(document.querySelectorAll('[role="group"][aria-label="Repository"] .azure-inbox__chip'))
            .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1)
            .map((el) => el.textContent),
        );
        expect(overflowing).toEqual([]);
        assertNoErrors(page);
      });

      test("the connection dialog fits the screen: fields, polling checkbox, Test and Save are reachable", async ({
        page,
      }) => {
        await openApp(page, mock);
        await expect(page.getByText(REVIEW_TITLE)).toBeVisible({ timeout: 10_000 });
        if (narrow) await page.locator(".azure-inbox__menu-trigger").click();
        await page.getByRole("button", { name: /Add connection/ }).click();
        const dialog = page.locator(".dialog");
        for (const label of ["Host URL", "PAT", "Project filters", "SSH host"]) {
          await expect(dialog.getByText(label, { exact: false }).first()).toBeAttached();
        }
        const box = await dialog.boundingBox();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width + 1);
        // The checkbox is a small box next to its text, not a full-width input in the middle of the row.
        const polling = dialog.getByRole("checkbox");
        expect((await polling.boundingBox())!.width).toBeLessThan(30);
        const save = dialog.getByRole("button", { name: "Save connection" });
        await save.scrollIntoViewIfNeeded();
        await expect(save).toBeInViewport();
        await expect(dialog.getByRole("button", { name: "Test connection" })).toBeInViewport();
        // Nothing in the dialog is wider than the dialog.
        const wide = await dialog.evaluate(
          (el) =>
            Array.from(el.querySelectorAll("input, button, small, p")).filter(
              (child) => child.getBoundingClientRect().right > el.getBoundingClientRect().right + 1,
            ).length,
        );
        expect(wide).toBe(0);
        assertNoErrors(page);
      });
    });
  }

  test("a full link picks the connection whose host matches and opens the merge request on it", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, hostsMock);
    await expect(page.getByText(REVIEW_TITLE)).toBeVisible({ timeout: 10_000 });
    await page
      .getByRole("textbox", { name: "Merge request link or group/project!iid" })
      .fill("https://gitlab.com/acme/platform/payments/-/merge_requests/7");
    await expect(page.getByRole("button", { name: "Open", exact: true })).toBeEnabled();
    const open = page.waitForRequest(
      (r) => r.method() === "POST" && r.url().includes("/api/gitlab/pull-request/open-by-reference"),
    );
    await page.getByRole("button", { name: "Open", exact: true }).click();
    expect((await open).postDataJSON()).toMatchObject({
      reference: "https://gitlab.com/acme/platform/payments/-/merge_requests/7",
      connectionId: "gl-2",
    });
    assertNoErrors(page);
  });

  for (const viewport of viewports) {
    test(`Activity Log lists the calls and keeps the table inside the pane (${viewport.name})`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await openApp(page, auditMock);
      await expect(page.getByText(REVIEW_TITLE)).toBeVisible({ timeout: 10_000 });
      if (viewport.width <= 768) {
        await page.locator(".azure-inbox__tabs-trigger").click();
        await page
          .locator(".azure-inbox--tabs-menu-open .azure-inbox__toolbar")
          .getByRole("button", { name: /^Activity Log/ })
          .click();
      } else {
        await page.getByRole("button", { name: /^Activity Log/ }).click();
      }
      await expect(page.getByText("approveMergeRequest")).toBeVisible();
      await expect(page.getByText("insufficient_scope").or(page.getByText("403"))).toBeVisible();
      // The page itself never scrolls sideways; a wide table scrolls inside its own container.
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      assertNoErrors(page);
    });
  }

  for (const viewport of viewports) {
    test(`New Branch wizard lists GitLab projects, says when the list is incomplete and searches the server (${viewport.name})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await openApp(page, wizardMock);
      await expect(page.getByText(REVIEW_TITLE)).toBeVisible({ timeout: 10_000 });
      if (viewport.width <= 768) await page.locator(".azure-inbox__menu-trigger").click();
      await page.getByRole("button", { name: "New Branch" }).click();
      const dialog = page.locator(".dialog");
      await dialog.locator(".nb-item", { hasText: "Work GitLab" }).click();
      await expect(dialog.getByText("Select project")).toBeVisible();
      await expect(dialog.getByTestId("qf-repos-partial")).toContainText("incomplete");
      await expect(dialog.locator(".nb-item")).toHaveCount(2);
      const search = page.waitForRequest(
        (r) =>
          r.method() === "POST" && r.url().includes("/api/gitlab/quickfix/list-repos") && !!r.postDataJSON().search,
      );
      await dialog.getByRole("searchbox", { name: "Search projects" }).fill("ledger");
      expect((await search).postDataJSON()).toMatchObject({ connectionId: "gl-1", search: "ledger" });
      await expect(dialog.locator(".nb-item")).toHaveCount(1);
      await expect(dialog.getByTestId("qf-repos-partial")).toHaveCount(0);
      const box = await dialog.boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width + 1);
      assertNoErrors(page);
    });
  }
});
