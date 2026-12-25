import { expect, test, type Page } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { assertNoErrors, openApp, pickOption } from "./helpers.js";

const screenshotDir = process.env.NEW_ISSUE_SCREENSHOTS;
const project = {
  id: 101,
  name: "payments",
  fullName: "acme/platform/payments",
  webUrl: "https://gitlab.example.test/acme/platform/payments",
  defaultBranch: "main",
  canWrite: true,
};
const found = {
  connectionId: "gh-1",
  provider: "github",
  repository: "acme/web",
  id: "7",
  number: 7,
  title: "Sign in button does nothing",
  state: "open",
  url: "https://github.com/acme/web/issues/7",
};

function startMock() {
  return startMockServer({
    fixture: "gitlab-mr-inbox-rich",
    patchState(state) {
      state.meta = {
        ...state.meta,
        capabilities: { ...state.meta?.capabilities, mobileGitHubIssueCreate: true, mobileGitLabIssueCreate: true },
      };
      state.__gitlabIssues = { projects: [project], issues: [], assignees: [], notes: {} };
      const profileId = state.appState.activeProfileId || "default";
      const connection = { profileId, enabled: true, currentUserLogin: "developer", status: "ok" };
      state.github = {
        ...state.github,
        connections: [{ ...connection, id: "gh-1", label: "GitHub work", repositoryFilters: ["acme/web"] }],
      };
      const gitea = { ...connection, id: "gt-1", label: "Gitea work", hostUrl: "https://forge.example.test" };
      state.appState.settings.integrations.gitea = { enabled: true, connections: [gitea] };
      state.gitea = { connections: [gitea], inbox: {}, pullRequests: {} };
    },
  });
}

async function openSearch(page: Page, provider: "GitHub" | "GitLab" | "Gitea", query: string) {
  await page.getByRole("button", { name: "Search files, sessions and issues", exact: true }).click();
  await page.getByRole("group", { name: "Search in", exact: true }).getByRole("button", { name: provider }).click();
  const panel = page.locator(".jira-header-search__panel");
  await panel.getByRole("searchbox").first().fill(query);
  return panel;
}

async function screenshot(page: Page, name: string) {
  if (!screenshotDir) return;
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${screenshotDir}/${name}.png`, animations: "disabled" });
}

for (const size of [
  { width: 390, height: 844 },
  { width: 360, height: 780 },
]) {
  for (const provider of ["GitHub", "GitLab", "Gitea"] as const) {
    test(`a phone creates a ${provider} issue from the search at ${size.width}px`, async ({ page }) => {
      const mock = await startMock();
      const created: unknown[] = [];
      try {
        await page.addInitScript(() => {
          (window as unknown as { StridetermHost: unknown }).StridetermHost = { postMessage() {} };
        });
        await page.route("**/api/github/issue-search", (route) =>
          route.fulfill({ json: { state: "empty", issues: [], exact: false, partial: false } }),
        );
        await page.route("**/api/github/issues/create", (route) => {
          created.push(route.request().postDataJSON());
          return route.abort();
        });
        await page.route("**/api/gitlab/issues/create", (route) => {
          created.push(route.request().postDataJSON());
          return route.abort();
        });
        await page.route("**/api/gitea/request", (route) => {
          const request = route.request().postDataJSON();
          if (request.operation === "repositories")
            return route.fulfill({
              json: { repositories: [{ fullName: "team/service" }, { fullName: "team/web" }], partial: false },
            });
          if (request.operation === "create-issue") {
            created.push(request);
            return route.abort();
          }
          return route.fulfill({ json: { items: [], partial: false } });
        });
        await page.setViewportSize(size);
        await openApp(page, mock);
        const panel = await openSearch(page, provider, "Login fails on Safari");
        // What is left above an open keyboard.
        await page.setViewportSize({ width: size.width, height: 480 });
        const newIssue = panel.getByRole("button", { name: "New issue", exact: true });
        await expect(newIssue).toBeInViewport({ ratio: 1 });
        await expect(panel.getByRole("button", { name: "Create a new issue" })).toBeVisible();
        await page.setViewportSize(size);
        if (provider === "GitHub" && size.width === 390) await screenshot(page, "phone-new-issue-list");
        await page.setViewportSize({ width: size.width, height: 480 });
        await newIssue.click();
        const title = panel.getByLabel("Title", { exact: true });
        await expect(title).toHaveValue("Login fails on Safari");
        if (provider === "Gitea") {
          // Two repositories: nothing is prefilled, so pick one.
          await pickOption(panel.getByRole("button", { name: "Repository", exact: true }), "team/service");
          await expect(page.getByRole("listbox")).toHaveCount(0);
        }
        const description = panel.getByLabel("Description", { exact: true });
        await description.fill("Steps to reproduce");
        for (const field of [title, description]) {
          expect(
            await field.evaluate((element) => parseFloat(getComputedStyle(element).fontSize)),
          ).toBeGreaterThanOrEqual(16);
        }
        await expect(panel.getByTestId("gh-attachments")).toHaveCount(0);
        await page.setViewportSize(size);
        if (size.width === 390) await screenshot(page, `phone-new-issue-${provider.toLowerCase()}`);
        await page.setViewportSize({ width: size.width, height: 480 });
        const submit = panel.getByRole("button", { name: "Create issue", exact: true });
        await submit.scrollIntoViewIfNeeded();
        await expect(submit).toBeInViewport({ ratio: 1 });
        await expect(submit).toBeEnabled();
        await page.setViewportSize(size);
        await submit.click();
        await expect(panel.getByRole("alert")).toContainText("The issue may have been created.");
        await expect(title).toHaveValue("Login fails on Safari");
        await expect(submit).toBeDisabled();
        expect(created).toHaveLength(1);
        if (provider === "GitLab") {
          await expect(panel.getByRole("alert")).toBeInViewport({ ratio: 1 });
          await expect(panel.locator("footer").getByRole("button", { name: "Close" })).toBeInViewport({ ratio: 1 });
          await screenshot(page, `phone-new-issue-gitlab-lost-${size.width}`);
        }
        expect(
          await panel.evaluate((element) => element.scrollWidth <= element.clientWidth),
          "no sideways scrolling",
        ).toBe(true);
        assertNoErrors(page);
      } finally {
        await page.close();
        await mock.close();
      }
    });
  }
}

test("a phone creates a GitHub issue from a result list", async ({ page }) => {
  const mock = await startMock();
  try {
    await page.addInitScript(() => {
      (window as unknown as { StridetermHost: unknown }).StridetermHost = { postMessage() {} };
    });
    await page.route("**/api/github/issue-search", (route) =>
      route.fulfill({ json: { state: "ok", issues: [found], exact: false, partial: false } }),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, mock);
    const panel = await openSearch(page, "GitHub", "Sign in");
    await expect(panel.getByRole("button", { name: /Sign in button does nothing/ })).toBeVisible();
    await expect(panel.getByRole("button", { name: "New issue", exact: true })).toBeInViewport({ ratio: 1 });
    await screenshot(page, "phone-new-issue-list");
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});
