import { test, expect, type Page } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

/**
 * The GitLab review flows of a phone's web client (390×844) and a desktop window (1280×720), against the
 * docs-derived `gitlab-mr-review` fixture: summary decisions, Push & publish and Send as review with their per-step
 * results, the Conflicts and Agent tabs, system activity, "Fix failing checks", and that no tab overflows sideways.
 * Writes are asserted on the request the renderer sends; the mock server answers review Git operations through its
 * `review-git:operation` event, like the runtime.
 */

const TITLE = "Add retry with jitter to invoice sender";
const PR_KEY = "gl-1:101:7";

const viewports = [
  { name: "desktop", width: 1280, height: 720 },
  { name: "phone", width: 390, height: 844 },
];

const PUBLISHED_LINK = "https://gitlab.example.test/acme/platform/payments/-/merge_requests/7#note_5001";

async function openTab(page: Page, label: RegExp, narrow: boolean): Promise<void> {
  if (narrow) await page.locator(".review-shell__tabs-trigger").click();
  await page.locator(".review-subtabs .azure-tab", { hasText: label }).click();
}

async function openActionsMenu(page: Page, narrow: boolean): Promise<void> {
  if (narrow) await page.locator(".review-shell__menu-trigger").click();
}

/** True when something inside `root` pokes out past the viewport's right edge (a clipped card, a widened grid). */
async function overflowsSideways(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const limit = window.innerWidth;
    const bad: string[] = [];
    for (const el of Array.from(
      document.querySelectorAll(
        ".review-panel, .review-card, .review-comment-card, .gitlab-publish, .pipelines-fix__panel",
      ),
    )) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.right > limit + 1) bad.push(`${el.className} right=${Math.round(rect.right)}`);
    }
    return bad;
  });
}

test.describe("GitLab review flows — mocked", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  let conflictMock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({
      fixture: "gitlab-mr-review",
      patchState: (payload) => {
        // The journal the Push & publish result is read from (the pane shows the newest operation after a publish).
        // Premium/Ultimate approval rules, as normalizeApprovals keeps them.
        payload.gitlab.pullRequests["gl-1:101:7"].approvals.rules = [
          {
            id: 1,
            name: "Security team with a very long rule name that has to wrap on a phone",
            type: "regular",
            approvalsRequired: 2,
            approved: false,
            approvedBy: [{ id: 3, username: "bob", name: "Bob Example" }],
            eligibleApprovers: [{ id: 4, username: "carol", name: "Carol Example" }],
          },
          {
            id: 2,
            name: "All Members",
            type: "any_approver",
            approvalsRequired: 1,
            approved: true,
            approvedBy: [{ id: 5, username: "dave" }],
          },
        ];
        payload.reviewBridge.pullRequests["gl-1:101:7"].publishOperations = [
          {
            operationId: "op-pub-1",
            kind: "publish",
            state: "needs-attention",
            items: [
              {
                commentKey: "k1",
                body: "Should the retry count be configurable?",
                state: "published",
                url: PUBLISHED_LINK,
              },
              {
                commentKey: "k2",
                location: "src/billing/invoice.ts:12",
                body: "Rename",
                state: "needs-anchor",
                message: "Re-add it on the current diff.",
              },
            ],
          },
        ];
      },
      reviewGitResult: (start) => {
        if (start.kind === "push-and-publish") {
          return {
            result: {
              push: { status: "pushed", message: "Pushed 1 commit to feat/invoice-retry" },
              publish: {
                attempted: true,
                published: ["k1"],
                failed: [{ commentKey: "k2", error: "Anchor is outdated" }],
              },
            },
          };
        }
        if (start.kind === "submit-review") {
          return {
            result: {
              review: {
                operationId: "op-review-1",
                kind: "send-as-review",
                state: "needs-attention",
                items: [
                  {
                    commentKey: "k1",
                    body: "Should the retry count be configurable?",
                    state: "published",
                    url: PUBLISHED_LINK,
                  },
                  {
                    commentKey: "k2",
                    location: "src/billing/invoice.ts:12",
                    body: "Rename",
                    state: "needs-anchor",
                    message: "Re-add it on the current diff.",
                  },
                ],
                bulk: { state: "published" },
                approve: { state: "failed", message: "GitLab refused the approval." },
              },
            },
          };
        }
        return { result: {} };
      },
    });
    conflictMock = await startMockServer({
      fixture: "gitlab-mr-review",
      patchState: (payload) => {
        const detail = payload.gitlab.pullRequests["gl-1:101:7"];
        detail.hasConflicts = true;
        detail.detailedMergeStatus = "conflict";
      },
    });
  });
  test.afterAll(async () => {
    await mock?.close();
    await conflictMock?.close();
  });

  for (const viewport of viewports) {
    const narrow = viewport.width <= 768;
    test.describe(viewport.name, () => {
      test.beforeEach(async ({ page }) => {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
      });

      test("Summary approves, requests changes and marks as reviewed through the GitLab decision route", async ({
        page,
      }) => {
        await openApp(page, mock);
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        await expect(page.getByTestId("gitlab-approval-state")).toContainText("1 of 2 required");
        for (const [label, decision] of [
          ["Approve", "approve"],
          ["Request changes", "request_changes"],
          ["Mark as reviewed", "reviewed"],
        ] as const) {
          const request = page.waitForRequest(
            (r) => r.method() === "POST" && r.url().includes("/api/gitlab/pull-request/review-decision"),
          );
          const button = page.getByRole("button", { name: label, exact: true });
          await button.scrollIntoViewIfNeeded();
          if (narrow) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(36);
          await button.click();
          expect((await request).postDataJSON()).toMatchObject({ prKey: PR_KEY, decision });
        }
        assertNoErrors(page);
      });

      test("Summary lists the approval rules with their progress and approvers inside the screen", async ({ page }) => {
        await openApp(page, mock);
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        const rules = page.getByTestId("gitlab-approval-rules");
        await expect(rules.locator("li")).toHaveCount(2);
        await expect(rules).toContainText("1 of 2 required");
        await expect(rules).toContainText("Approved by Bob Example");
        await expect(rules).toContainText("Can approve: Carol Example");
        await expect(rules.locator("li").nth(1)).toContainText("1 of 1 required");
        const right = await rules.evaluate((el) => el.getBoundingClientRect().right);
        expect(right).toBeLessThanOrEqual(viewport.width + 1);
        assertNoErrors(page);
      });

      test("Push & publish starts the operation and reports the push and the comment that did not publish", async ({
        page,
      }) => {
        await openApp(page, mock);
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        const before = mock.reviewGitStarts.length;
        await openActionsMenu(page, narrow);
        await page.getByRole("button", { name: /^Push & publish/ }).click();
        await expect.poll(() => mock.reviewGitStarts.length).toBe(before + 1);
        expect(mock.reviewGitStarts[before]).toMatchObject({ kind: "push-and-publish" });
        // The push stands and the comment that could not be published is named, never repeated or hidden.
        await expect(
          page.getByText(/Push succeeded, but 1 comment could not be published: Anchor is outdated/),
        ).toBeVisible();
        await expect(page.getByText(/Pushed 1 commit to feat\/invoice-retry/)).toBeVisible();
        // GitLab shows what happened to every comment.
        const steps = page.getByTestId("gitlab-publish-steps");
        await expect(steps).toContainText("Published");
        await expect(steps).toContainText("Needs a new anchor");
        await expect(steps).toContainText("Re-add it on the current diff.");
        await expect(steps.getByRole("link", { name: "Open on GitLab" })).toHaveAttribute("href", PUBLISHED_LINK);
        expect(await overflowsSideways(page)).toEqual([]);
        assertNoErrors(page);
      });

      test("Send as review sends the decision and keeps the per-step result when a step did not finish", async ({
        page,
      }) => {
        await openApp(page, mock);
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        await openActionsMenu(page, narrow);
        await page.getByRole("button", { name: /Send as review/ }).click();
        const panel = page.getByTestId("gitlab-publish-panel");
        // The radio sits next to its text (the global input width used to push it to the middle of the row).
        const radio = panel.getByLabel("Comments only");
        expect((await radio.boundingBox())!.width).toBeLessThan(30);
        await panel.getByLabel(/^Approve/).check();
        const before = mock.reviewGitStarts.length;
        await panel.getByTestId("gitlab-send-review").click();
        await expect.poll(() => mock.reviewGitStarts.length).toBe(before + 1);
        expect(mock.reviewGitStarts[before]).toMatchObject({
          kind: "submit-review",
          review: { decision: "approve" },
        });
        const steps = panel.getByTestId("gitlab-publish-steps");
        await expect(steps).toContainText("Needs a new anchor");
        await expect(steps).toContainText("Publish the review");
        await expect(steps).toContainText("GitLab refused the approval.");
        // Not every step finished: the panel stays open instead of closing on a half-done review.
        await expect(panel).toBeVisible();
        expect(await overflowsSideways(page)).toEqual([]);
        assertNoErrors(page);
      });

      test("Comments keeps system notes in a collapsed activity list that never becomes a thread", async ({ page }) => {
        await openApp(page, mock);
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        await openTab(page, /^Comments/, narrow);
        const notes = page.getByTestId("gitlab-system-notes");
        await expect(notes).toContainText("System activity (2)");
        await expect(page.getByText("added 2 commits")).toBeHidden();
        await notes.locator("summary").click();
        await expect(notes.getByText("added 2 commits")).toBeVisible();
        await expect(page.locator("[data-thread-id='2001']")).toHaveCount(0);
        expect(await overflowsSideways(page)).toEqual([]);
        assertNoErrors(page);
      });

      test("Conflicts says the merge request is conflict-free, and from the server when it is not", async ({
        page,
      }) => {
        await openApp(page, mock);
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        await openTab(page, /^Conflicts/, narrow);
        await expect(page.getByText(/can be merged without conflicts into/)).toBeVisible();
        assertNoErrors(page);

        await openApp(page, conflictMock);
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        await openTab(page, /^Conflicts/, narrow);
        await expect(page.getByText(/can be merged without conflicts into/)).toHaveCount(0);
        await expect(page.getByText(/^Conflicts (detected|in \d+ files?)/)).toBeVisible();
        expect(await overflowsSideways(page)).toEqual([]);
      });

      test("Agent tab lists the prompts and how to connect an agent", async ({ page }) => {
        await openApp(page, mock);
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        await openTab(page, /^Agent/, narrow);
        await expect(page.getByRole("button", { name: "Prompts", exact: true })).toBeVisible();
        await page.getByRole("button", { name: "Connect your agent" }).click();
        await expect(page.getByText(/MCP/).first()).toBeVisible();
        expect(await overflowsSideways(page)).toEqual([]);
        assertNoErrors(page);
      });

      test("Fix failing checks previews exactly what is handed over, with Copy and Paste kept manual", async ({
        page,
      }) => {
        await openApp(page, mock);
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        await openTab(page, /^Pipelines/, narrow);
        await page.getByRole("button", { name: "Fix failing checks…" }).click();
        // The checkbox sits next to the check's name, not in the middle of the row.
        const box = page.getByLabel("Include test").first();
        expect((await box.boundingBox())!.width).toBeLessThan(30);
        await box.check();
        await page.getByTestId("fix-prepare").click();
        await expect(page.getByTestId("fix-preview")).toContainText("expected 3 retries, received 2");
        await expect(page.getByTestId("fix-copy")).toBeVisible();
        // No agent session runs in this workspace: the paste is refused and says why, nothing is typed anywhere.
        const before = mock.terminalInputs.length;
        await page.getByTestId("fix-send").click();
        await expect(page.getByTestId("fix-note")).toContainText(
          /No agent session|not open in this window|Copy for agent/,
        );
        expect(mock.terminalInputs.length).toBe(before);
        expect(await overflowsSideways(page)).toEqual([]);
        assertNoErrors(page);
      });

      test("no review tab pushes a card past the screen's right edge", async ({ page }) => {
        await openApp(page, mock);
        await expect(page.getByText(TITLE).first()).toBeVisible({ timeout: 10_000 });
        for (const tab of [/^Summary/, /^Files/, /^Comments/, /^Conflicts/, /^Pipelines/, /^Agent/]) {
          await openTab(page, tab, narrow);
          expect(await overflowsSideways(page), String(tab)).toEqual([]);
        }
        // A 40-character discussion id is shortened instead of widening the thread card.
        await openTab(page, /^Comments/, narrow);
        await expect(
          page.locator(".review-comment-card h4", { hasText: /^Thread #[0-9a-f]{8}$/ }).first(),
        ).toBeVisible();
        assertNoErrors(page);
      });
    });
  }
});
