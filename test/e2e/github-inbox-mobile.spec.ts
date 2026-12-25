import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors, pickOption } from "./helpers.js";
import { gitHubProjectPageRetryMessage } from "../../electron/shared/github-project.js";

test("opens both saved GitHub Projects views from a tracking worktree", async ({ page }) => {
  const gitFixture = JSON.parse(await readFile(new URL("../fixtures/mobile-git.json", import.meta.url), "utf8"));
  const mock = await startMockServer({
    fixture: "github-pr-inbox-rich",
    patchState(state) {
      state.appState.workspaces.push(...gitFixture.appState.workspaces);
      state.appState.profiles[0].workspaceIds.push("ws-app");
      state.appState.profiles[0].projectIds.push("ws-app");
      state.appState.activeWorkspaceId = "ws-app";
      state.appState.activeProjectId = "ws-app";
      state.workspace = gitFixture.workspace;
      state.git = gitFixture.git;
      const views = state.github.connections[0].projects;
      views.push({ ...views[0], viewId: "view-2", viewName: "Triage", url: views[0].url.replace(/1$/, "2") });
    },
  });
  try {
    const requests: unknown[] = [];
    await page.route("**/api/github/project-board", async (route) => {
      const request = route.request().postDataJSON();
      requests.push(request);
      const { viewId } = request;
      const viewNumber = viewId === "view-1" ? 1 : 2;
      await route.fulfill({
        json: {
          title: "Engineering",
          url: `https://github.com/orgs/mock-org/projects/1/views/${viewNumber}`,
          layout: "TABLE_LAYOUT",
          viewer: "mock-user",
          fields: [],
          items: ["web-app", "tools"].map((name, index) => ({
            id: `${viewId}-${name}`,
            title: `View ${viewNumber} ${name}`,
            type: "ISSUE",
            number: index + 1,
            repository: `example/${name}`,
            fields: {},
            fieldsPartial: false,
            assignees: [],
          })),
          partial: false,
          nextCursor: null,
        },
      });
    });
    await openApp(page, mock);
    const projects = page.locator(".github-projects");
    const gitView = page.locator(".git-view");
    for (const [viewName, viewNumber] of [
      ["Roadmap", 1],
      ["Triage", 2],
    ] as const) {
      if (viewNumber === 2) await page.getByText("Web App", { exact: true }).first().click();
      await page.locator('[data-role="tab-strip"] button.tab[data-view-id="git:ws-app"]').click();
      await gitView.locator("summary").getByText("GitHub", { exact: true }).click();
      await gitView.getByRole("button", { name: viewName, exact: true }).click();
      await expect(projects.getByRole("button", { name: "GitHub project or view" })).toContainText(viewName);
      await expect(projects.getByRole("button", { name: `View ${viewNumber} web-app` })).toBeVisible();
      await expect(projects.getByRole("button", { name: `View ${viewNumber} tools` })).toHaveCount(0);
      await projects.getByRole("button", { name: "Show whole project" }).click();
      await expect(projects.getByRole("button", { name: `View ${viewNumber} tools` })).toBeVisible();
    }
    expect(requests).toEqual([
      { connectionId: "gh-1", projectId: "project-1", viewId: "view-1" },
      { connectionId: "gh-1", projectId: "project-1", viewId: "view-2" },
    ]);
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

/**
 * Mobile / responsive E2E tests for the GitHub Inbox pane. Mirrors the
 * Azure mobile spec but exercises InboxPane.vue with provider="github"
 * (formerly GitHubInboxPane.vue) + the .azure-inbox shell classes (the
 * GitHub pane reuses the same chrome).
 */

test.describe("GitHub Inbox — mocked", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({
      fixture: "github-pr-inbox-rich",
      patchState(state) {
        state.github.connections.push({
          ...state.github.connections[0],
          id: "gh-2",
          label: "Second GitHub",
          currentUserLogin: "second-user",
        });
      },
    });
  });
  test.afterAll(async () => {
    await mock?.close();
  });

  test("loads workspace and shows PR rows from the mocked inbox", async ({ page }) => {
    await openApp(page, mock);
    // Default tab is "All" for the github provider; the rich fixture seeds 3
    // items in recentlyUpdated.
    await expect(page.getByText("Mobile-friendly Azure DevOps + GitHub panes")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText("Add /tunnel Telegram command")).toBeVisible();
    await expect(page.getByText("Fix WebGL fallback on integrated GPUs")).toBeVisible();
    assertNoErrors(page);
  });

  test("finds a failed Actions run and keeps its job log usable across viewports and themes", async ({
    page,
  }, testInfo) => {
    const logText = "<log> Unit tests failed\n" + "long-unbroken-log-token".repeat(40);
    const run = {
      id: 51,
      workflowId: 16,
      name: "Build on main",
      branch: "main",
      headSha: "a".repeat(40),
      event: "push",
      state: "failure",
      createdAt: "2026-03-17T10:00:00Z",
      attempt: 2,
      url: "https://github.com/mock-org/strideterm/actions/runs/51",
      pullRequestUrls: [],
    };
    const queries: unknown[] = [];
    await page.route("**/api/github/actions-catalog", async (route) => {
      const query = route.request().postDataJSON();
      queries.push(query);
      await route.fulfill({
        json:
          query.kind === "workflows"
            ? {
                kind: "workflows",
                items: [{ id: 16, name: "Build", path: ".github/workflows/build.yml", state: "active" }],
                partial: false,
              }
            : query.kind === "runs"
              ? { kind: "runs", items: [run], partial: false }
              : {
                  kind: "attempt",
                  run,
                  attempt: query.attempt,
                  state: "failure",
                  partial: false,
                  jobs: [
                    {
                      id: 77,
                      name: "Unit tests",
                      status: "completed",
                      conclusion: "failure",
                      steps: [{ number: 1, name: "Run unit tests", status: "completed", conclusion: "failure" }],
                    },
                  ],
                },
      });
    });
    const logs: unknown[] = [];
    await page.route("**/api/github/actions-job-log", async (route) => {
      const job = route.request().postDataJSON();
      logs.push(job);
      await route.fulfill({
        json: {
          runId: job.runId,
          attempt: job.attempt,
          headSha: job.headSha,
          jobId: job.jobId,
          text: logText,
          truncated: true,
          capped: false,
        },
      });
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, mock);
    await page.locator(".azure-inbox__tabs-trigger").click();
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    await page.getByRole("combobox", { name: "Actions repository" }).fill("mock-org/strideterm");
    await page.getByRole("button", { name: "Load workflows" }).click();
    await pickOption(page.getByRole("button", { name: "Workflow", exact: true }), "Build");
    await pickOption(page.getByRole("button", { name: "Run status" }), "Failed");
    await page.getByRole("button", { name: "Find runs" }).click();
    await page.getByRole("button", { name: "Build on main" }).click();
    await expect(page.getByText("Attempt 2 of 2")).toBeVisible();
    await page.getByRole("button", { name: "Previous attempt" }).click();
    await expect(page.getByText("Attempt 1 of 2")).toBeVisible();
    await page.getByText("Unit tests · Failure", { exact: true }).click();
    await expect(page.getByText("Run unit tests · Failure", { exact: true })).toBeVisible();
    expect(queries).toEqual([
      { connectionId: "gh-1", repository: "mock-org/strideterm", kind: "workflows", page: 1 },
      {
        connectionId: "gh-1",
        repository: "mock-org/strideterm",
        kind: "runs",
        page: 1,
        workflowId: 16,
        status: "failure",
      },
      {
        connectionId: "gh-1",
        repository: "mock-org/strideterm",
        kind: "attempt",
        runId: 51,
        headSha: run.headSha,
        attempt: 2,
      },
      {
        connectionId: "gh-1",
        repository: "mock-org/strideterm",
        kind: "attempt",
        runId: 51,
        headSha: run.headSha,
        attempt: 1,
      },
    ]);
    await page.getByRole("button", { name: "Load job log" }).click();
    const log = page.getByRole("region", { name: "Job log" });
    await expect(log.locator("pre")).toContainText("Unit tests failed");
    await expect(log.getByText("Showing the end of the job log.")).toBeVisible();
    expect(logs).toEqual([
      {
        connectionId: "gh-1",
        repository: "mock-org/strideterm",
        runId: 51,
        attempt: 1,
        headSha: run.headSha,
        jobId: 77,
      },
    ]);
    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      for (const width of [320, 390, 768, 1280]) {
        const height = width === 320 ? 568 : 844;
        await page.setViewportSize({ width, height });
        const close = log.getByRole("button", { name: "Close job log" });
        await expect(close).toBeVisible();
        await expect
          .poll(
            () =>
              log.evaluate((element) => {
                const { left, right } = element.getBoundingClientRect();
                return left >= 0 && right <= document.documentElement.clientWidth;
              }),
            { message: `Job log fits the ${width}px viewport in ${theme} theme` },
          )
          .toBe(true);
        if (theme === "dark" && width <= 390) {
          await page.screenshot({
            path: testInfo.outputPath(`github-actions-${width}x${height}.png`),
            animations: "disabled",
          });
        }
      }
    }
    await page.setViewportSize({ width: 390, height: 844 });
    let releaseLog!: () => void;
    const pendingLog = new Promise<void>((resolve) => {
      releaseLog = resolve;
    });
    await page.route(
      "**/api/github/actions-job-log",
      async (route) => {
        await pendingLog;
        await route.fulfill({ json: { text: "Late log from the previous attempt" } }).catch(() => {});
      },
      { times: 1 },
    );
    await log.getByRole("button", { name: "Close job log" }).click();
    try {
      await Promise.all([
        page.waitForRequest("**/api/github/actions-job-log"),
        page.getByRole("button", { name: "Load job log" }).click(),
      ]);
      await expect(log.getByRole("button", { name: "Cancel log load" })).toBeVisible();
      const [aborted] = await Promise.all([
        page.waitForEvent("requestfailed", {
          predicate: (request) => new URL(request.url()).pathname === "/api/github/actions-job-log",
        }),
        page.getByRole("button", { name: "Next attempt" }).click(),
      ]);
      expect(aborted.failure()?.errorText).toBe("net::ERR_ABORTED");
    } finally {
      releaseLog();
    }
    await expect(log).toHaveCount(0);
    await expect(page.getByText("Attempt 2 of 2")).toBeVisible();
    assertNoErrors(page);
  });

  test("desktop viewport shows tabs and actions inline (no popover triggers)", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await openApp(page, mock);
    await expect(page.locator(".azure-inbox__tabs-trigger")).toBeHidden();
    await expect(page.locator(".azure-inbox__menu-trigger")).toBeHidden();
    // The desktop inline toolbar carries Refresh + Add connection.
    await expect(page.getByRole("button", { name: /^Refresh/ })).toBeVisible();
    assertNoErrors(page);
  });

  test("portrait mobile viewport collapses chrome into popover triggers", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, mock);
    await expect(page.getByText("Mobile-friendly Azure DevOps + GitHub panes")).toBeVisible({ timeout: 10_000 });
    await expect(page.locator(".azure-inbox__tabs-trigger")).toBeVisible();
    await expect(page.locator(".azure-inbox__menu-trigger")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Refresh/ })).toBeHidden();
    assertNoErrors(page);
  });

  test("clicking ⋮ Actions opens the GitHub actions popover", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, mock);
    await expect(page.getByText("Mobile-friendly Azure DevOps + GitHub panes")).toBeVisible({ timeout: 10_000 });
    await page.locator(".azure-inbox__menu-trigger").click();
    await expect(page.getByRole("button", { name: /^Refresh/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Add connection/ })).toBeVisible();
    // Backdrop dismisses
    await page.locator(".azure-inbox__menu-backdrop").click();
    await expect(page.getByRole("button", { name: /^Refresh/ })).toBeHidden();
    assertNoErrors(page);
  });

  test("clicking the tabs trigger opens tabs popover and switches to My PRs", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, mock);
    await expect(page.getByText("Mobile-friendly Azure DevOps + GitHub panes")).toBeVisible({ timeout: 10_000 });
    await page.locator(".azure-inbox__tabs-trigger").click();
    const popover = page.locator(".azure-inbox--tabs-menu-open .azure-inbox__toolbar");
    await expect(popover).toBeVisible();
    await popover.getByRole("button", { name: /^My PRs/ }).click();
    await expect(popover).toBeHidden();
    // Only the "author"-role PR survives the My PRs filter.
    await expect(page.getByText("Fix WebGL fallback on integrated GPUs")).toBeVisible();
    await expect(page.getByText("Mobile-friendly Azure DevOps + GitHub panes")).toBeHidden();
    assertNoErrors(page);
  });

  for (const width of [390, 1280]) {
    test(`switches the search panel between Jira and GitHub at ${width}px`, async ({ page }) => {
      await page.route("**/api/jira/**", async (route) => {
        const path = new URL(route.request().url()).pathname;
        const jira = {
          id: "jira-work",
          profileId: "default",
          enabled: true,
          label: "Work Jira",
          webUrl: "https://jira.example",
          issueKeyPrefixes: ["WEB"],
        };
        const mine = {
          ref: { connectionId: "jira-work", issueId: "1", issueKey: "WEB-1" },
          summary: "Fix the login",
          status: "To Do",
          statusCategory: "new",
          updated: "2026-03-01T04:20:00Z",
        };
        const mineRow = {
          connectionId: "jira-work",
          label: "Work Jira",
          issues: [mine],
          hasMore: false,
          cache: { fetchedAt: Date.now(), stale: false },
        };
        await route.fulfill({
          json:
            path === "/api/jira/connections"
              ? [jira]
              : path === "/api/jira/my-issues"
                ? { connections: [mineRow] }
                : { issues: [], nudged: 0 },
        });
      });
      await page.route("**/api/github/issue-search", (route) =>
        route.fulfill({ json: { issues: [], exact: false, partial: false } }),
      );
      await page.setViewportSize({ width, height: 844 });
      await openApp(page, mock);
      // The counters stay reachable in a workspace without a folder: in the header on desktop.
      const badge = page.getByRole("button", { name: "My To Do issues: 1", exact: true });
      if (width === 1280) await expect(badge).toBeVisible();
      const panel = page.locator(".jira-header-search__panel");
      const input = panel.getByRole("searchbox");
      // This workspace has no folder, so search starts in Sessions.
      await page.getByRole("button", { name: "Search files, sessions and issues", exact: true }).click();
      const group = page.getByRole("group", { name: "Search in", exact: true });
      const jira = group.getByRole("button", { name: "Jira", exact: true });
      const github = group.getByRole("button", { name: "GitHub", exact: true });
      await jira.click();
      await expect(jira).toHaveAttribute("aria-pressed", "true");
      await expect(input).toHaveAttribute("placeholder", "Search Jira…");
      // And inside the panel on a phone.
      if (width === 390) await expect(panel.locator(".jira-header-search__counter")).toHaveCount(2);
      await input.fill("login");
      await Promise.all([page.waitForRequest("**/api/jira/search"), input.press("Enter")]);
      await github.click();
      await expect(github).toHaveAttribute("aria-pressed", "true");
      await expect(input).toHaveAttribute("placeholder", "Search GitHub…");
      await input.fill("#44");
      await Promise.all([page.waitForRequest("**/api/github/issue-search"), input.press("Enter")]);
      if (width === 390) await page.setViewportSize({ width: 320, height: 844 });
      await expect
        .poll(() =>
          panel.evaluate((element) => {
            const bounds = element.getBoundingClientRect();
            return bounds.left >= 0 && bounds.right <= document.documentElement.clientWidth;
          }),
        )
        .toBe(true);
      await jira.click();
      await expect(jira).toHaveAttribute("aria-pressed", "true");
      await expect(input).toHaveAttribute("placeholder", "Search Jira…");
      assertNoErrors(page);
    });
  }

  test("switches the compact GitHub search account while a request is pending", async ({ page }) => {
    let releaseFirstSearch!: () => void;
    const firstSearch = new Promise<void>((resolve) => (releaseFirstSearch = resolve));
    await page.route("**/api/github/issue-search", async (route) => {
      const { connectionId } = route.request().postDataJSON();
      if (connectionId === "gh-1") await firstSearch;
      await route
        .fulfill({
          json: {
            exact: false,
            partial: false,
            issues: [
              {
                provider: "github",
                id: "700",
                connectionId,
                repository: "mock-org/web",
                number: 44,
                title: connectionId === "gh-1" ? "Previous account issue" : "Current account issue",
                state: "open",
                url: "https://github.com/mock-org/web/issues/44",
                updatedAt: "2026-03-01T04:20:00Z",
              },
            ],
          },
        })
        .catch(() => undefined);
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, mock);
    await page.getByRole("button", { name: "Search files, sessions and issues", exact: true }).click();
    await page.getByRole("group", { name: "Search in", exact: true }).getByRole("button", { name: "GitHub" }).click();
    const panel = page.getByRole("dialog", { name: "GitHub", exact: true });
    const input = panel.getByRole("searchbox");
    try {
      await input.fill("#44");
      await Promise.all([page.waitForRequest("**/api/github/issue-search"), input.press("Enter")]);
      const [aborted] = await Promise.all([
        page.waitForEvent("requestfailed", {
          predicate: (request) =>
            request.url().endsWith("/api/github/issue-search") && request.postDataJSON()?.connectionId === "gh-1",
        }),
        pickOption(panel.getByRole("button", { name: "GitHub connection" }), "Second GitHub"),
      ]);
      expect(aborted.failure()?.errorText).toBe("net::ERR_ABORTED");
      await input.fill("#44");
      const current = page.waitForRequest(
        (request) =>
          request.url().endsWith("/api/github/issue-search") && request.postDataJSON()?.connectionId === "gh-2",
      );
      await input.press("Enter");
      await current;
      await expect(panel.getByText("Current account issue")).toBeVisible();
    } finally {
      releaseFirstSearch();
    }
    await page.setViewportSize({ width: 320, height: 844 });
    await expect(panel.getByText("Current account issue")).toBeVisible();
    await expect(panel.getByText("Previous account issue")).toHaveCount(0);
    await expect
      .poll(() =>
        panel.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          return bounds.left >= 0 && bounds.right <= document.documentElement.clientWidth;
        }),
      )
      .toBe(true);
    assertNoErrors(page);
  });

  test("searches Issues on mobile and keeps the selected issue readable across widths", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const repository = "acme/widgets";
    const body = "Long reproduction identifier: " + "unbroken-issue-detail".repeat(35);
    const requests: unknown[] = [];
    await page.route("**/api/github/issue-search", async (route) => {
      const request = route.request().postDataJSON();
      requests.push(request);
      await route.fulfill({
        json: {
          exact: request.includeBody === true,
          partial: false,
          issues: [
            {
              provider: "github",
              id: "700",
              connectionId: request.connectionId,
              repository,
              number: 44,
              title: "Handle expired sessions",
              state: "open",
              url: `https://github.com/${repository}/issues/44`,
              updatedAt: "2026-03-01T04:20:00Z",
              ...(request.includeBody && { body }),
            },
          ],
        },
      });
    });
    await openApp(page, mock);
    await page.locator(".azure-inbox__tabs-trigger").click();
    await page
      .locator(".azure-inbox--tabs-menu-open .azure-inbox__toolbar")
      .getByRole("button", { name: "Issues", exact: true })
      .click();

    const issues = page.getByRole("region", { name: "GitHub search results" });
    await expect(issues).toBeVisible();
    await issues.getByRole("combobox", { name: "GitHub search repository" }).fill(repository);
    // Opening the tab already ran the default search (open issues); the Issues tab searches by itself as a filter
    // changes, so the repository filter triggers the second request.
    await expect.poll(() => requests.length).toBe(2);
    await issues.getByRole("button", { name: /Handle expired sessions/ }).click();
    const detail = issues.getByRole("article");
    await expect(detail.getByText(body)).toBeVisible();
    const link = detail.getByRole("link", { name: "Open on GitHub" });
    await expect(link).toHaveAttribute("href", `https://github.com/${repository}/issues/44`);
    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      for (const width of [320, 390, 768, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        await expect
          .poll(
            () =>
              detail.evaluate((element) => {
                const { left, right } = element.getBoundingClientRect();
                return (
                  left >= 0 &&
                  right <= document.documentElement.clientWidth &&
                  element.scrollWidth <= element.clientWidth
                );
              }),
            { message: `Issue detail fits the ${width}px viewport in ${theme} theme` },
          )
          .toBe(true);
      }
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await detail.getByRole("button", { name: "Back to results" }).click();
    await expect(issues.getByRole("button", { name: /Handle expired sessions/ })).toBeVisible();
    expect(requests).toEqual([
      expect.objectContaining({ query: "", state: "open" }),
      expect.objectContaining({ query: "", repository }),
      { connectionId: "gh-1", query: `${repository}#44`, expectedIssueId: "700", includeBody: true },
    ]);
    assertNoErrors(page);
  });

  for (const batch of [false, true]) {
    test(
      batch
        ? "queues two GitHub issues on a paired phone"
        : "starts implementation from a GitHub result on a paired phone",
      async ({ page }) => {
        await page.setViewportSize({ width: batch ? 320 : 390, height: 844 });
        const phone = await startMockServer({
          fixture: "github-pr-inbox-rich",
          patchState(state) {
            state.meta.capabilities = { ...state.meta.capabilities, issueDevelopment: true };
            state.appState.tabTemplates = [{ id: "agent", title: "Codex", command: "codex" }];
          },
        });
        try {
          const repository = "acme/widgets";
          await page.route("**/api/github/issue-search", (route) =>
            route.fulfill({
              json: {
                exact: true,
                partial: false,
                issues: [
                  {
                    provider: "github",
                    id: "700",
                    connectionId: "gh-1",
                    repository,
                    number: 44,
                    title: "Handle expired sessions",
                    state: "open",
                    url: "https://github.com/acme/widgets/issues/44",
                    updatedAt: "2026-03-01T04:20:00Z",
                    body: "Reproduce by logging out",
                  },
                  ...(batch
                    ? [
                        {
                          provider: "github",
                          id: "701",
                          connectionId: "gh-1",
                          repository,
                          number: 45,
                          title: "Handle sign-in",
                          state: "open",
                          url: "https://github.com/acme/widgets/issues/45",
                          updatedAt: "2026-03-01T04:20:00Z",
                        },
                      ]
                    : []),
                ],
              },
            }),
          );
          await page.route("**/api/github/quickfix/list-repos", (route) =>
            route.fulfill({
              json: {
                repositories: [
                  {
                    name: "widgets",
                    fullName: repository,
                    owner: "acme",
                    remoteUrl: "https://github.com/acme/widgets.git",
                    defaultBranch: "main",
                  },
                  ...(batch
                    ? [
                        {
                          provider: "github",
                          id: "701",
                          connectionId: "gh-1",
                          repository,
                          number: 45,
                          title: "Handle sign-in",
                          state: "open",
                          url: "https://github.com/acme/widgets/issues/45",
                          updatedAt: "2026-03-01T04:20:00Z",
                        },
                      ]
                    : []),
                ],
              },
            }),
          );
          await page.route("**/api/github/quickfix/list-branches", (route) =>
            route.fulfill({ json: { branches: ["main"] } }),
          );
          const submissions: unknown[] = [];
          await page.route(batch ? "**/api/issue/development/batch" : "**/api/issue/development/start", (route) => {
            submissions.push(route.request().postDataJSON());
            return route.fulfill({ json: { started: true, operationId: "op-started", replayed: false } });
          });
          await openApp(page, phone);
          await page.locator(".azure-inbox__tabs-trigger").click();
          await page
            .locator(".azure-inbox--tabs-menu-open .azure-inbox__toolbar")
            .getByRole("button", { name: "Issues", exact: true })
            .click();
          const results = page.getByRole("region", { name: "GitHub search results" });
          if (batch) {
            await results.getByRole("button", { name: "Select issues" }).click();
            await results.getByLabel("Select acme/widgets#44").check();
            await results.getByLabel("Select acme/widgets#45").check();
            await results.getByRole("button", { name: /Configure batch/ }).click();
          } else {
            await results.getByRole("button", { name: /Handle expired sessions/ }).click();
            await results.getByRole("button", { name: "Start development" }).click();
          }
          const fields = page.locator(".issue-agent");
          await expect(fields).toBeVisible();
          await fields.getByLabel("Development mode").click();
          await page.getByText("Implement", { exact: true }).click();
          await fields.locator("textarea").fill("Test session expiry");
          if (batch) {
            await page.getByLabel("Parallel issues").click();
            await page.getByRole("option", { name: "1", exact: true }).click();
            await page.getByRole("button", { name: "Start 2 issues" }).click();
            await expect.poll(() => submissions.length).toBe(1);
            expect(submissions[0]).toMatchObject({
              action: "start",
              concurrency: 1,
              items: [
                { source: { number: 44 }, mode: "implement", agent: "codex" },
                { source: { number: 45 }, mode: "implement", agent: "codex" },
              ],
            });
          } else {
            await page.locator("footer").getByRole("button", { name: "Start development" }).click();
            await expect.poll(() => submissions.length).toBe(1);
            expect(submissions[0]).toMatchObject({
              source: { provider: "github", connectionId: "gh-1", repository, number: 44, issueId: "700" },
              target: { provider: "github", connectionId: "gh-1", owner: "acme", repo: "widgets", baseBranch: "main" },
              mode: "implement",
              agent: "codex",
              task: "Test session expiry",
              idempotencyKey: expect.any(String),
            });
          }
          await expect(fields).toHaveCount(0);
          assertNoErrors(page);
        } finally {
          await page.close();
          await phone.close();
        }
      },
    );
  }

  test("loads saved Projects on demand and retries a failed page without losing cards on mobile", async ({ page }) => {
    const repository = "mock-org/" + "long-repository-name".repeat(4);
    const card = (id: string, title: string) => ({
      id,
      title,
      type: "ISSUE",
      number: 42,
      repository,
      fields: {},
      fieldsPartial: false,
      assignees: [],
    });
    const requests: unknown[] = [];
    await page.route("**/api/github/project-board", async (route) => {
      const request = route.request().postDataJSON();
      requests.push(request);
      if (request.cursor && requests.length === 2) {
        await route.fulfill({ status: 500, json: { error: gitHubProjectPageRetryMessage } });
        return;
      }
      await route.fulfill({
        json: {
          title: "Engineering",
          url: "https://github.com/orgs/mock-org/projects/1/views/1",
          layout: "TABLE_LAYOUT",
          viewer: "mock-user",
          fields: [],
          items: request.cursor ? [card("issue-2", "Second work item")] : [card("issue-1", "First work item")],
          partial: false,
          nextCursor: request.cursor ? null : "next",
        },
      });
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, mock);
    expect(requests).toEqual([]);
    await page.locator(".azure-inbox__tabs-trigger").click();
    await page.getByRole("button", { name: "Projects", exact: true }).click();
    const projects = page.locator(".github-projects");
    await expect(projects.getByRole("button", { name: /First work item/ })).toBeVisible();
    await projects.getByRole("button", { name: "Load more cards" }).click();
    await expect(projects.getByRole("alert")).toHaveText(gitHubProjectPageRetryMessage);
    await expect(projects.getByRole("button", { name: /First work item/ })).toBeVisible();
    await projects.getByRole("button", { name: "Load more cards" }).click();
    await expect(projects.getByRole("button", { name: /Second work item/ })).toBeVisible();
    await expect(projects.getByRole("button", { name: /First work item/ })).toBeVisible();
    await expect(projects.getByRole("alert")).toHaveCount(0);
    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      for (const width of [320, 390, 768, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        await expect
          .poll(
            () =>
              projects.evaluate((element) => {
                const { left, right } = element.getBoundingClientRect();
                return (
                  left >= 0 &&
                  right <= document.documentElement.clientWidth &&
                  element.scrollWidth <= element.clientWidth
                );
              }),
            { message: `Projects fits the ${width}px viewport in ${theme} theme` },
          )
          .toBe(true);
        await expect(projects.getByRole("button", { name: /Second work item/ })).toBeVisible();
      }
    }
    expect(requests).toEqual([
      { connectionId: "gh-1", projectId: "project-1", viewId: "view-1" },
      { connectionId: "gh-1", projectId: "project-1", viewId: "view-1", cursor: "next" },
      { connectionId: "gh-1", projectId: "project-1", viewId: "view-1", cursor: "next" },
    ]);
    assertNoErrors(page);
  });

  test("keeps Projects repository preferences scoped to the selected account", async ({ page }) => {
    await page.route("**/api/github/project-board", async (route) => {
      const { connectionId } = route.request().postDataJSON();
      await route.fulfill({
        json: {
          title: "Engineering",
          url: "https://github.com/orgs/mock-org/projects/1/views/1",
          layout: "TABLE_LAYOUT",
          viewer: connectionId,
          fields: [],
          items: ["web", "tools"].map((name, index) => ({
            id: `${connectionId}-${name}`,
            title: `${connectionId} ${name}`,
            type: "ISSUE",
            number: index + 1,
            repository: `mock-org/${name}`,
            fields: {},
            fieldsPartial: false,
            assignees: [],
          })),
          partial: false,
          nextCursor: null,
        },
      });
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, mock);
    await page.locator(".azure-inbox__tabs-trigger").click();
    await page.getByRole("button", { name: "Projects", exact: true }).click();
    const projects = page.locator(".github-projects");
    const account = projects.getByRole("button", { name: "GitHub connection" });
    const repository = projects.getByRole("button", { name: "Project repository" });
    await expect(projects.getByRole("button", { name: /gh-1 web/ })).toBeVisible();
    await pickOption(repository, "mock-org/web");
    await expect(projects.getByRole("button", { name: /gh-1 tools/ })).toHaveCount(0);

    await pickOption(account, "Second GitHub");
    await expect(projects.getByRole("button", { name: /gh-2 tools/ })).toBeVisible();
    await expect(repository).toHaveText("All repositories");
    await pickOption(repository, "mock-org/tools");
    await expect(projects.getByRole("button", { name: /gh-2 web/ })).toHaveCount(0);

    await page.setViewportSize({ width: 1280, height: 844 });
    await pickOption(account, "Mock GitHub");
    await expect(projects.getByRole("button", { name: /gh-1 web/ })).toBeVisible();
    await expect(projects.getByRole("button", { name: /gh-1 tools/ })).toHaveCount(0);
    await expect(repository).toHaveText("mock-org/web");
    assertNoErrors(page);
  });

  test("restores and removes a saved GitHub inbox view", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await openApp(page, mock);
    await page.getByRole("button", { name: /^My PRs/ }).click();
    await page.getByRole("checkbox", { name: "Hide drafts" }).check();
    const sort = page.getByRole("button", { name: "Sort", exact: true });
    await pickOption(sort, "Created");
    const views = page.locator(".github-inbox__saved-views");
    const openViews = () => views.locator("summary").click();
    await openViews();
    await page.getByRole("textbox", { name: "Inbox view name" }).fill("Ready to review");
    await page.getByRole("button", { name: "Save view", exact: true }).click();
    await expect(views.getByRole("button", { name: "Ready to review", exact: true })).toBeVisible();
    await page.evaluate(() => {
      const prefix = "strideterm.github-inbox-views.";
      const key = Object.keys(localStorage).find((key) => key.startsWith(prefix) && !key.endsWith(".identity"))!;
      const [profile, workspace] = JSON.parse(decodeURIComponent(key.slice(prefix.length)));
      const otherProfile = prefix + encodeURIComponent(JSON.stringify([profile + "-other", workspace]));
      localStorage.setItem(otherProfile, JSON.stringify([{ name: "Other profile view", tab: "all" }]));
    });

    await openApp(page, mock);
    await page.getByRole("checkbox", { name: "Hide drafts" }).uncheck();
    await pickOption(sort, "Last activity");
    await openViews();
    await expect(views.getByRole("button", { name: "Other profile view" })).toHaveCount(0);
    await views.getByRole("button", { name: "Ready to review", exact: true }).click();
    await expect(page.getByRole("checkbox", { name: "Hide drafts" })).toBeChecked();
    await expect(sort).toHaveText("Created");
    await expect(page.getByRole("button", { name: /^My PRs/ })).toHaveClass(/azure-tab--active/);
    if (!(await views.locator("summary").evaluate((summary) => (summary.parentElement as HTMLDetailsElement).open))) {
      await openViews();
    }
    await views.getByRole("button", { name: "Remove inbox view Ready to review" }).click();
    await expect(views.getByRole("button", { name: "Ready to review", exact: true })).toHaveCount(0);
    assertNoErrors(page);
  });

  test("looks up a PR outside the inbox and loads a file patch on demand", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const requests: Array<{ reference: string; includeFiles?: boolean; filePath?: string }> = [];
    await page.route("**/api/github/pull-request-lookup", async (route) => {
      const request = route.request().postDataJSON();
      requests.push(request);
      await route.fulfill({
        json: {
          prKey: "gh:acme/widgets:999",
          repository: "acme/widgets",
          number: 999,
          pullRequestNodeId: "saved-node",
          pullRequestRestId: 701,
          title: `PR outside the inbox ${"LongUnbrokenTitle".repeat(12)}`,
          body: "Preview before opening a checkout.",
          state: "open",
          draft: true,
          sourceBranch: `feature/${"long-branch".repeat(18)}`,
          targetBranch: "main",
          webUrl: "https://github.com/acme/widgets/pull/999",
          stack: {
            status: "member",
            number: 12,
            trunk: "main",
            layers: [
              {
                number: 999,
                webUrl: "https://github.com/acme/widgets/pull/999",
                title: `Stack layer ${"LongUnbrokenTitle".repeat(12)}`,
                state: "draft",
              },
            ],
          },
          ...(request.includeFiles && { files: [{ path: "src/widgets.ts", status: "modified" }] }),
          ...(request.filePath && { patch: "@@ -1 +1 @@\n-old text\n+new text" }),
        },
      });
    });
    await openApp(page, mock);
    await page.locator(".azure-inbox__menu-trigger").click();
    await page.getByRole("button", { name: "Find pull request" }).click();
    await page.getByRole("textbox", { name: "Pull request reference" }).fill("acme/widgets#999");
    await page.getByRole("button", { name: "Look up" }).click();
    const heading = page.getByRole("heading", { name: /PR outside the inbox/ });
    await expect(heading).toBeVisible();
    expect(
      await heading.evaluate(
        (element) =>
          element.scrollWidth <= element.clientWidth &&
          element.getBoundingClientRect().right <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    const stackLayer = page.getByRole("button", { name: /Stack layer/ });
    await expect(stackLayer).toBeVisible();
    expect(await stackLayer.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    const branches = page.locator(".github-pr-lookup__branches");
    await expect(branches).toContainText("feature/long-branch");
    expect(await branches.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(requests).toHaveLength(1);
    await page.locator(".github-pr-lookup__files summary").click();
    await page.getByRole("button", { name: "Changed file" }).click();
    await page.getByRole("option", { name: "src/widgets.ts" }).click();
    await expect(page.getByText("+new text", { exact: true })).toBeVisible();
    expect(requests[1]).toMatchObject({ includeFiles: true });
    expect(requests[2]).toMatchObject({ filePath: "src/widgets.ts" });

    await page.getByRole("button", { name: "Save PR", exact: true }).click();
    await expect(page.getByText("Saved PR", { exact: true })).toBeVisible();
    const legacyUrls = await page.evaluate(() => {
      const prefix = "strideterm.github-saved-prs.";
      const key = Object.keys(localStorage).find((key) => key.startsWith(prefix))!;
      const [profile, account, login, origin] = JSON.parse(decodeURIComponent(key.slice(prefix.length)));
      const otherProfile = prefix + encodeURIComponent(JSON.stringify([profile + "-other", account, login, origin]));
      localStorage.setItem(otherProfile, JSON.stringify(["https://github.com/acme/private/pull/42"]));
      const current = JSON.parse(localStorage.getItem(key)!);
      localStorage.setItem(key, JSON.stringify([...current, "https://other.example/acme/foreign/pull/43"]));
      return current;
    });
    expect(legacyUrls).toEqual(["https://github.com/acme/widgets/pull/999"]);
    await openApp(page, mock);
    await page.locator(".azure-inbox__menu-trigger").click();
    await page.getByRole("button", { name: "Find pull request" }).click();
    const saved = page.locator(".github-pr-lookup__saved");
    await saved.locator("summary").click();
    const savedPr = saved.getByRole("button", { name: "acme/widgets#999", exact: true });
    await expect(savedPr).toBeVisible();
    await expect(saved.getByRole("button", { name: /acme\/(private|foreign)/ })).toHaveCount(0);
    expect(requests).toHaveLength(3);
    await savedPr.click();
    await expect(page.getByRole("heading", { name: /PR outside the inbox/ })).toBeVisible();
    expect(requests[3]).toMatchObject({
      reference: "https://github.com/acme/widgets/pull/999",
      expectedDiffNodeId: "saved-node",
      expectedDiffRestId: 701,
    });
    await saved.getByRole("button", { name: "Remove saved PR acme/widgets#999" }).click();
    await expect(saved).toHaveCount(0);
    assertNoErrors(page);
  });

  test("checks asynchronous merge status on mobile without losing the selected PR", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const url = "https://github.com/acme/widgets/pull/42";
    const id = "630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42";
    const requests: Array<{ reference: string; mergeRequestId?: string }> = [];
    await page.route("**/api/github/pull-request-lookup", async (route) => {
      const request = route.request().postDataJSON();
      requests.push(request);
      await route.fulfill({
        json: {
          prKey: "gh:acme/widgets:42",
          repository: "acme/widgets",
          number: 42,
          title: "PR with a merge request",
          state: "open",
          webUrl: url,
          ...(request.mergeRequestId && {
            mergeRequest: { request: { status: "enqueued" }, pullRequestState: "merged", queue: "unknown" },
          }),
        },
      });
    });
    await openApp(page, mock);
    await page.locator(".azure-inbox__menu-trigger").click();
    await page.getByRole("button", { name: "Find pull request" }).click();
    await page.getByRole("textbox", { name: "Pull request reference" }).fill(url);
    await page.getByRole("button", { name: "Look up" }).click();
    await page.getByText("Check a queued merge", { exact: true }).click();
    await page.getByRole("textbox", { name: "Queued merge request ID" }).fill(id);
    await page.getByRole("button", { name: "Check merge status" }).click();
    const status = page.locator(".github-pr-lookup__merge-request").getByRole("status");
    await expect(status.locator("dd")).toHaveText(["Added to merge queue", "merged"]);
    await expect(page.getByRole("heading", { name: /PR with a merge request/ })).toBeVisible();
    expect(requests[1]).toMatchObject({ reference: url, mergeRequestId: id });
    assertNoErrors(page);
  });

  test("searches GitHub PR titles on demand and opens the verified preview", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const webUrl = "https://github.com/acme/widgets/pull/123";
    let searchRequests = 0;
    await page.route("**/api/github/pull-request-search", async (route) => {
      searchRequests++;
      expect(route.request().postDataJSON()).toEqual({
        connectionId: "gh-1",
        query: "Retry rendering",
        state: "open",
        draft: false,
        author: "alice",
        label: "Needs review",
        head: "fix",
        base: "main",
      });
      await route.fulfill({
        json: { partial: true, items: [{ webUrl, title: "Retry rendering", repository: "acme/widgets", number: 123 }] },
      });
    });
    await page.route("**/api/github/pull-request-lookup", async (route) => {
      expect(route.request().postDataJSON()).toMatchObject({ connectionId: "gh-1", reference: webUrl });
      await route.fulfill({
        json: {
          prKey: "gh-1:acme/widgets:123",
          repository: "acme/widgets",
          number: 123,
          title: "Retry rendering",
          body: "Verified search preview",
          state: "open",
          draft: false,
          webUrl,
          sourceBranch: "fix",
          targetBranch: "main",
        },
      });
    });
    await openApp(page, mock);
    await page.locator(".azure-inbox__menu-trigger").click();
    await page.getByRole("button", { name: "Find pull request" }).click();
    const lookup = page.getByRole("region", { name: "Find a GitHub pull request" });
    await lookup.getByText("Search GitHub pull requests", { exact: true }).click();
    await lookup.getByRole("textbox", { name: "Pull request title keywords" }).fill("Retry rendering");
    await pickOption(lookup.getByRole("button", { name: "Pull request state" }), "Open");
    await pickOption(lookup.getByRole("button", { name: "Pull request draft status" }), "Ready for review");
    await lookup.getByRole("textbox", { name: "Pull request author" }).fill("Alice");
    await lookup.getByRole("textbox", { name: "Pull request label" }).fill("Needs review");
    await lookup.getByText("Branch filters", { exact: true }).click();
    await lookup.getByRole("textbox", { name: "Source branch" }).fill("fix");
    await lookup.getByRole("textbox", { name: "Target branch" }).fill("main");
    await lookup.getByRole("button", { name: "Save search", exact: true }).click();
    expect(searchRequests).toBe(0);
    await lookup.getByRole("button", { name: "Search GitHub", exact: true }).click();
    await expect(lookup.getByText("Showing partial search results.")).toBeVisible();
    await lookup.getByRole("button", { name: "acme/widgets#123 · Retry rendering" }).click();
    await expect(lookup.getByText("Verified search preview")).toBeVisible();
    expect(searchRequests).toBe(1);

    await openApp(page, mock);
    await page.locator(".azure-inbox__menu-trigger").click();
    await page.getByRole("button", { name: "Find pull request" }).click();
    await lookup.getByText("Search GitHub pull requests", { exact: true }).click();
    const saved = lookup.getByRole("list", { name: "Saved GitHub searches" });
    await expect(
      saved.getByRole("button", {
        name: "Retry rendering · Open · Ready for review · @alice · Needs review · From fix · Into main",
        exact: true,
      }),
    ).toBeVisible();
    expect(searchRequests).toBe(1);
    await saved
      .getByRole("button", {
        name: "Retry rendering · Open · Ready for review · @alice · Needs review · From fix · Into main",
        exact: true,
      })
      .click();
    await expect(lookup.getByText("Showing partial search results.")).toBeVisible();
    expect(searchRequests).toBe(2);
    await saved
      .getByRole("button", {
        name: "Remove saved search Retry rendering · Open · Ready for review · @alice · Needs review · From fix · Into main",
      })
      .click();
    await expect(saved).toHaveCount(0);
    assertNoErrors(page);
  });

  test("loads more title search results on demand and keeps earlier results during retry", async ({ page }) => {
    const first = {
      number: 42,
      repository: "acme/widgets",
      title: "Retry rendering",
      webUrl: "https://github.com/acme/widgets/pull/42",
    };
    const next = {
      ...first,
      number: 43,
      title: "Retry rendering edge case",
      webUrl: "https://github.com/acme/widgets/pull/43",
    };
    const requested: Array<number | undefined> = [];
    await page.route("**/api/github/pull-request-search", async (route) => {
      const page = route.request().postDataJSON().page;
      requested.push(page);
      if (!page) {
        await route.fulfill({ json: { items: [first], nextPage: 2, partial: false } });
        return;
      }
      if (requested.length === 2) {
        await route.fulfill({ status: 503, json: { error: "GitHub unavailable" } });
        return;
      }
      await route.fulfill({ json: { items: [first, next], partial: true, reachedResultLimit: 150 } });
    });
    await openApp(page, mock);
    await page.getByRole("button", { name: "Find pull request" }).click();
    const lookup = page.getByRole("region", { name: "Find a GitHub pull request" });
    await lookup.getByText("Search GitHub pull requests", { exact: true }).click();
    await lookup.getByRole("textbox", { name: "Pull request title keywords" }).fill("Retry rendering");
    await lookup.getByRole("button", { name: "Search GitHub", exact: true }).click();
    const loadMore = lookup.getByRole("button", { name: "Load more search results" });
    await expect(loadMore).toBeVisible();
    expect(requested).toEqual([undefined]);
    await loadMore.click();
    await expect(lookup.getByRole("alert")).toBeVisible();
    await expect(lookup.getByRole("button", { name: "acme/widgets#42 · Retry rendering", exact: true })).toBeVisible();
    await loadMore.click();
    await expect(lookup.getByRole("button", { name: "acme/widgets#43 · Retry rendering edge case" })).toBeVisible();
    await expect(lookup.getByRole("button", { name: "acme/widgets#42 · Retry rendering", exact: true })).toHaveCount(1);
    await expect(lookup.getByText("Showing up to 150 results.", { exact: false })).toBeVisible();
    await expect(loadMore).toHaveCount(0);
    expect(requested).toEqual([undefined, 2, 2]);
  });

  test("loads recently closed PRs on demand and opens a read-only preview", async ({ page }) => {
    let historyRequests = 0;
    const url = "https://github.com/acme/widgets/pull/42";
    const merged = {
      repository: "acme/widgets",
      number: 42,
      title: "Merged fix",
      webUrl: url,
      closedAt: "2026-03-16T10:00:00Z",
      merged: true,
    };
    await page.route("**/api/github/closed-pull-requests", async (route) => {
      historyRequests++;
      if (historyRequests === 1) {
        expect(route.request().postDataJSON()).toEqual({ connectionId: "gh-1" });
        await route.fulfill({ json: { partial: false, nextPage: 2, items: [merged] } });
        return;
      }
      expect(route.request().postDataJSON()).toEqual({ connectionId: "gh-1", page: 2 });
      if (historyRequests === 2) {
        await route.fulfill({ status: 503, json: { error: "GitHub unavailable" } });
        return;
      }
      await route.fulfill({
        json: {
          partial: false,
          items: [
            merged,
            { ...merged, number: 43, title: "Closed without merge", webUrl: url.replace(/42$/, "43"), merged: false },
          ],
        },
      });
    });
    await page.route("**/api/github/pull-request-lookup", async (route) => {
      expect(route.request().postDataJSON()).toMatchObject({ connectionId: "gh-1", reference: url });
      await route.fulfill({
        json: {
          prKey: "gh-1:acme/widgets:42",
          repository: "acme/widgets",
          number: 42,
          title: "Merged fix",
          body: "Closed before preview",
          state: "merged",
          draft: false,
          sourceBranch: "fix",
          targetBranch: "main",
          webUrl: url,
        },
      });
    });
    await openApp(page, mock);
    await page.getByRole("button", { name: "Recently closed", exact: true }).click();
    const history = page.getByRole("region", { name: "Recently closed pull requests" });
    await expect(history).toBeVisible();
    expect(historyRequests).toBe(0);
    await history.getByRole("button", { name: "Load closed PRs" }).click();
    const loadMore = history.getByRole("button", { name: "Load more closed PRs" });
    await loadMore.click();
    await expect(history.getByRole("alert")).toBeVisible();
    await expect(history.getByText(/Merged ·/)).toBeVisible();
    await loadMore.click();
    await expect(history.getByText("Showing partial results.")).toBeVisible();
    await expect(history.getByRole("heading", { name: /Merged fix/ })).toHaveCount(1);
    await expect(history.getByRole("heading", { name: /Closed without merge/ })).toBeVisible();
    await expect(loadMore).toHaveCount(0);
    await history
      .locator("article")
      .filter({ hasText: "Merged fix" })
      .getByRole("button", { name: "Preview pull request" })
      .click();
    const lookup = page.getByRole("region", { name: "Find a GitHub pull request" });
    await expect(lookup.getByText("Closed before preview")).toBeVisible();
    await expect(lookup.getByRole("button", { name: "Review in worktree" })).toHaveCount(0);
    expect(historyRequests).toBe(3);
    assertNoErrors(page);
  });

  test("PR row layout switches to stacked (action buttons full-width)", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, mock);
    const firstRow = page.locator(".azure-pr-row").first();
    await expect(firstRow).toBeVisible({ timeout: 10_000 });
    const flexDirection = await firstRow.evaluate((el) => getComputedStyle(el).flexDirection);
    expect(flexDirection).toBe("column");
    assertNoErrors(page);
  });
});
