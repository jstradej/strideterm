import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { assertNoErrors, openApp } from "./helpers.js";

const MR_URL = "https://gitlab.example.test/acme/payments/-/merge_requests/41";

async function pickOption(
  page: import("@playwright/test").Page,
  button: import("@playwright/test").Locator,
  label: string,
) {
  await button.click();
  await page.getByRole("option", { name: label, exact: true }).click();
}

for (const viewport of [
  { name: "desktop", width: 1280, height: 800 },
  { name: "phone-narrow", width: 320, height: 720 },
  { name: "phone", width: 390, height: 844 },
  { name: "landscape", width: 844, height: 390 },
]) {
  test(`GitLab MR search, saved reference and hosted diff work on ${viewport.name}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    const mock = await startMockServer({
      fixture: "gitlab-mr-inbox-rich",
      patchState: (payload) => {
        payload.__gitlabMergeRequestDiscovery = {
          items: [
            {
              prKey: "gl-1:42:41",
              projectId: 42,
              projectPath: "acme/payments",
              iid: 41,
              title: "Refactor ledger exports",
              state: "open",
              draft: false,
              webUrl: MR_URL,
              headSha: "head-41",
            },
          ],
          previews: [
            {
              prKey: "gl-1:42:41",
              connectionId: "gl-1",
              projectId: 42,
              projectPath: "acme/payments",
              iid: 41,
              title: "Refactor ledger exports",
              body: "Hosted preview of the ledger update.",
              state: "open",
              draft: false,
              webUrl: MR_URL,
              sourceBranch: "feature/ledger-export",
              targetBranch: "main",
              headSha: "head-41",
              baseSha: "base-41",
              followed: false,
              files: [
                {
                  path: "src/ledger.ts",
                  status: "modified",
                  patch: "@@ -1 +1 @@\n-export const ledger = []\n+export const ledger = new Ledger()",
                  additions: 1,
                  deletions: 1,
                  collapsed: false,
                  tooLarge: false,
                  binary: false,
                },
              ],
              partial: false,
            },
          ],
        };
      },
    });
    try {
      await openApp(page, mock);
      if (viewport.width <= 900) await page.getByRole("button", { name: "Open actions menu" }).click();
      await page.getByRole("button", { name: "Find merge request" }).click();
      const lookup = page.getByRole("region", { name: "Find a GitLab merge request" });
      await page.getByRole("textbox", { name: "Merge request title keywords" }).fill("ledger");
      await pickOption(page, lookup.getByRole("button", { name: "Merge request state" }), "Open");
      await pickOption(page, lookup.getByRole("button", { name: "Merge request draft status" }), "Ready for review");
      await lookup.getByRole("textbox", { name: "Merge request author" }).fill("jdoe");
      await lookup.getByRole("textbox", { name: "Merge request label" }).fill("needs review");
      await lookup.getByText("Branch filters", { exact: true }).click();
      await lookup.getByRole("textbox", { name: "Source branch" }).fill("feature/ledger-export");
      await lookup.getByRole("textbox", { name: "Target branch" }).fill("main");
      await lookup.getByRole("button", { name: "Save search", exact: true }).click();
      await page.getByRole("button", { name: "Search GitLab" }).click();
      await expect(lookup.getByRole("button", { name: /acme\/payments!41.*Refactor ledger exports/ })).toBeVisible();
      const savedSearch = lookup.getByRole("list", { name: "Saved GitLab searches" });
      const savedLabel =
        "ledger · Open · Ready for review · @jdoe · needs review · From feature/ledger-export · Into main";
      await expect(savedSearch.getByRole("button", { name: savedLabel, exact: true })).toBeVisible();
      await savedSearch.getByRole("button", { name: savedLabel, exact: true }).click();
      await page.getByRole("button", { name: /acme\/payments!41.*Refactor ledger exports/ }).click();
      await expect(page.getByRole("heading", { name: /Refactor ledger exports/ })).toBeVisible();
      await expect(page.getByText("Hosted preview of the ledger update.")).toBeVisible();
      await page.getByRole("button", { name: "Changed file" }).click();
      await page.getByRole("option", { name: "src/ledger.ts" }).click();
      await expect(page.getByLabel("GitLab diff for src/ledger.ts")).toBeVisible();
      await page.getByRole("button", { name: "Save MR" }).click();
      await expect(page.getByText("Saved merge requests")).toBeVisible();
      const preview = page.locator("article.github-pr-lookup__result");
      await preview.scrollIntoViewIfNeeded();
      if (viewport.name === "phone-narrow" || viewport.name === "phone" || viewport.name === "landscape") {
        const screenshotPath = testInfo.outputPath(`gitlab-mr-preview-${viewport.name}.png`);
        if (viewport.name === "landscape") {
          await preview.evaluate((element) => element.scrollIntoView({ block: "start" }));
          await page.screenshot({ path: screenshotPath });
        } else {
          await preview.screenshot({ path: screenshotPath });
        }
      }
      await expect.poll(() => mock.gitlabMergeRequestRequests.length).toBe(3);
      expect(mock.gitlabMergeRequestRequests.map((request) => request.route)).toEqual([
        "/api/gitlab/pull-request-search",
        "/api/gitlab/pull-request-search",
        "/api/gitlab/pull-request-lookup",
      ]);
      expect(mock.gitlabMergeRequestRequests[0].body).toMatchObject({
        connectionId: "gl-1",
        query: "ledger",
        state: "opened",
        draft: false,
        author: "jdoe",
        label: "needs review",
        head: "feature/ledger-export",
        base: "main",
      });
      expect(mock.gitlabMergeRequestRequests[1].body).toEqual(mock.gitlabMergeRequestRequests[0].body);
      expect(mock.gitlabMergeRequestRequests[2].body).toMatchObject({
        connectionId: "gl-1",
        reference: MR_URL,
        expectedProjectId: 42,
        expectedIid: 41,
        expectedHeadSha: "head-41",
      });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
      ).toBe(true);
      await assertNoErrors(page);
    } finally {
      await page.close();
      await mock.close();
    }
  });
}
