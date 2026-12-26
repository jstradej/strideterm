import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { startMockServer } from "../mock-server.js";
import { assertNoErrors, openApp } from "./helpers.js";

// What a paired phone may do in a repository: each action once answered, once with the answer lost on the way.
const screenshotDir = process.env.PHONE_ACTION_SCREENSHOTS;
type AppStore = { payload: { appState: { activeProfileId?: string }; operations?: unknown } };
type AppWithPinia = { config: { globalProperties: { $pinia: { _s: Map<string, AppStore> } } } };
const sizes = [
  { width: 390, height: 844 },
  { width: 360, height: 780 },
];
const keyboardHeight = 480;
type MockServer = Awaited<ReturnType<typeof startMockServer>>;
type Mutable = Parameters<NonNullable<NonNullable<Parameters<typeof startMockServer>[0]>["patchState"]>>[0];

const project = {
  id: 101,
  name: "payments",
  fullName: "acme/platform/payments",
  webUrl: "https://gitlab.example.test/acme/platform/payments",
  defaultBranch: "main",
  canWrite: true,
};
const gitLabIssue = {
  provider: "gitlab",
  connectionId: "gl-1",
  projectId: 101,
  project: project.fullName,
  id: 505,
  iid: 5,
  title: "Retry failed payments safely",
  description: "Use a stable idempotency key before retrying the charge.",
  state: "opened",
  webUrl: `${project.webUrl}/-/work_items/5`,
  createdAt: "2026-03-17T10:00:00Z",
  updatedAt: "2026-03-17T10:05:00Z",
  author: "Morgan Lee",
  assignees: [],
  labels: ["payments"],
  confidential: false,
  permissions: { edit: true, comment: true, internalNote: true, assign: true, label: true, close: true, reopen: true },
};
const pipeline = {
  id: 55,
  project_id: 101,
  status: "failed",
  ref: "feature/payments",
  sha: "a".repeat(40),
  web_url: `${project.webUrl}/-/pipelines/55`,
  created_at: "2026-03-17T10:00:00Z",
  updated_at: "2026-03-17T10:05:00Z",
};
const run = {
  id: 51,
  workflowId: 16,
  name: "Deploy on main",
  branch: "main",
  headSha: "a".repeat(40),
  event: "push",
  state: "failure",
  createdAt: "2026-03-17T10:00:00Z",
  attempt: 2,
  url: "https://github.com/mock-org/strideterm/actions/runs/51",
  pullRequestUrls: [],
};
const gitHubIssue = {
  provider: "github",
  connectionId: "gh-1",
  repository: "mock-org/web-app",
  id: "9001",
  number: 77,
  title: "Login button misaligned on Safari",
  state: "open",
  url: "https://github.com/mock-org/web-app/issues/77",
  updatedAt: "2026-12-09T10:00:00Z",
  createdAt: "2026-12-01T10:00:00Z",
  author: "mock-user",
  labels: ["bug"],
  assignees: [],
  body: "The login button jumps on Safari.",
  permissions: { edit: true, label: true, assign: true, close: true, reopen: true, comment: true },
};

async function start(page: Page, fixture: string, patch: (state: Mutable) => void = () => {}): Promise<MockServer> {
  await page.addInitScript(() => {
    (window as unknown as { StridetermHost: unknown }).StridetermHost = { postMessage() {} };
  });
  return startMockServer({
    fixture,
    patchState(state) {
      state.meta = { ...state.meta, capabilities: { ...state.meta?.capabilities, mobileRepositoryActions: true } };
      patch(state);
    },
  });
}

/** Answers the first call of a write and drops the answer of every later one. */
async function answerOnce(page: Page, url: string, sent: unknown[], answer: (body: Record<string, never>) => unknown) {
  let calls = 0;
  await page.route(url, async (route: Route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    if (calls++) return route.abort();
    return route.fulfill({ json: answer(body) });
  });
}

async function screenshot(page: Page, name: string, target?: Locator) {
  if (!screenshotDir) return;
  await target?.scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  await page.screenshot({
    path: `${screenshotDir}/${name}-${page.viewportSize()!.width}x${page.viewportSize()!.height}.png`,
    animations: "disabled",
  });
}

/** The button can be reached with the keyboard open, then the page goes back to its full height. */
async function reachableOverKeyboard(page: Page, button: Locator, name: string) {
  const full = page.viewportSize()!;
  await page.setViewportSize({ width: full.width, height: keyboardHeight });
  await button.scrollIntoViewIfNeeded();
  // Scrolling stops on whole pixels, so a button of fractional height can miss a part of one.
  await expect(button).toBeInViewport({ ratio: 0.98 });
  await screenshot(page, `${name}-keyboard`);
  await page.setViewportSize(full);
}

async function noSidewaysScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
}

async function openInboxTab(page: Page, name: string) {
  await page.locator(".azure-inbox__tabs-trigger").click();
  await page.locator(".azure-inbox__tabs .azure-tab", { hasText: name }).click();
}

for (const size of sizes) {
  test(`edits and closes a GitLab issue from a phone at ${size.width}px`, async ({ page }) => {
    const mock = await start(page, "gitlab-mr-inbox-rich", (state) => {
      state.__gitlabIssues = { projects: [project], issues: [structuredClone(gitLabIssue)], assignees: [], notes: {} };
    });
    const updates: unknown[] = [];
    const closes: unknown[] = [];
    try {
      await answerOnce(page, "**/api/gitlab/issues/update", updates, (body) => ({
        issue: { ...gitLabIssue, ...(body as object), updatedAt: "2026-03-18T09:00:00Z" },
      }));
      await page.route("**/api/gitlab/issues/status", (route) => {
        closes.push(route.request().postDataJSON());
        return route.abort();
      });
      await page.setViewportSize(size);
      await openApp(page, mock);
      await page.getByRole("button", { name: "Search files, sessions and issues", exact: true }).click();
      await page.getByRole("group", { name: "Search in", exact: true }).getByRole("button", { name: "GitLab" }).click();
      const input = page.getByLabel("Search GitLab", { exact: true });
      await input.fill("retry failed");
      await input.press("Enter");
      const dialog = page.getByRole("dialog", { name: /^GitLab(?: search results)?$/u });
      await dialog.getByRole("button", { name: /Retry failed payments safely/ }).click();
      const detail = dialog.getByRole("article", { name: "GitLab issue detail" });
      await detail.getByRole("button", { name: "Edit issue" }).click();
      const title = detail.getByLabel("Title", { exact: true });
      await title.fill("Retry payments with one key");
      const find = await detail.getByRole("button", { name: "Find members" }).boundingBox();
      const members = await detail.getByLabel("Find project members").boundingBox();
      expect(Math.abs(find!.x - members!.x)).toBeLessThanOrEqual(1);
      const save = detail.getByRole("button", { name: "Save issue" });
      await reachableOverKeyboard(page, save, "gitlab-issue-edit");
      await save.click();
      await expect(dialog.getByText("Issue updated.")).toBeVisible();
      expect(updates).toHaveLength(1);

      await detail.getByRole("button", { name: "Edit issue" }).click();
      await title.fill("A second title");
      await save.click();
      const alert = dialog.getByRole("alert");
      await expect(alert).toContainText("The change may have reached GitLab.");
      await expect(title).toHaveValue("A second title");
      await expect(alert).toBeInViewport({ ratio: 1 });
      await expect(detail.getByRole("button", { name: "Cancel", exact: true })).toBeInViewport({ ratio: 1 });
      await screenshot(page, "gitlab-issue-edit-lost");
      await detail.getByRole("button", { name: "Cancel", exact: true }).click();

      await detail.getByRole("button", { name: "Close issue…" }).click();
      const confirm = detail.getByRole("button", { name: /^(Close issue|Confirm close)$/ });
      await reachableOverKeyboard(page, confirm, "gitlab-issue-close");
      await confirm.click();
      await expect(dialog.getByRole("alert")).toContainText("The change may have reached GitLab.");
      await expect(dialog.getByRole("alert")).toBeInViewport({ ratio: 1 });
      await expect(dialog.getByText("Issue updated.")).toHaveCount(0);
      await expect(confirm).toHaveCount(0);
      await screenshot(page, "gitlab-issue-close-lost");
      expect(closes).toHaveLength(1);
      await noSidewaysScroll(page);
      assertNoErrors(page);
    } finally {
      await page.close();
      await mock.close();
    }
  });

  test(`edits and closes a GitHub issue from a phone at ${size.width}px`, async ({ page }) => {
    const mock = await start(page, "github-pr-inbox-rich");
    const sent: unknown[] = [];
    let current = { ...gitHubIssue };
    try {
      await page.route("**/api/github/issue-search", (route) =>
        route.fulfill({ json: { exact: true, partial: false, issues: [current] } }),
      );
      await page.route("**/api/github/issues/update", (route) => {
        const body = route.request().postDataJSON();
        sent.push(body);
        if (body.action === "close") {
          current = { ...current, state: "closed", updatedAt: "2026-12-11T10:00:00Z" };
          return route.fulfill({ json: { state: "confirmed", issue: current } });
        }
        if (body.title.value === "A second title") return route.abort();
        current = { ...current, title: body.title.value, updatedAt: "2026-12-10T10:00:00Z" };
        return route.fulfill({ json: { state: "confirmed", issue: current } });
      });
      await page.setViewportSize(size);
      await openApp(page, mock);
      await openInboxTab(page, "Issues");
      const pane = page.locator(".azure-inbox");
      const input = pane.getByRole("searchbox").first();
      await input.fill("mock-org/web-app#77");
      await input.press("Enter");
      const issue = page.locator(".jira-header-search__github-issue");
      // An exact reference opens the issue by itself; its row in the list is there only for a moment.
      await expect(issue).toBeVisible();
      await issue.getByRole("button", { name: "Edit issue" }).click();
      await issue.getByLabel("Title", { exact: true }).fill("Login button jumps on Safari");
      const save = issue.getByRole("button", { name: "Save issue" });
      await reachableOverKeyboard(page, save, "github-issue-edit");
      await save.click();
      await expect(issue.getByText("Issue updated.")).toBeVisible();
      expect(sent[0]).toMatchObject({ expectedUpdatedAt: gitHubIssue.updatedAt });

      await issue.getByRole("button", { name: "Edit issue" }).click();
      await issue.getByLabel("Title", { exact: true }).fill("A second title");
      await save.click();
      const alert = issue.getByRole("alert");
      await expect(alert).toContainText("The change may have reached GitHub.");
      expect(sent[1]).toMatchObject({ expectedUpdatedAt: "2026-12-10T10:00:00Z" });
      await alert.scrollIntoViewIfNeeded();
      await screenshot(page, "github-issue-edit-lost");
      // The typed text comes back with the issue as GitHub has it now.
      await issue.getByRole("button", { name: "Refresh issue details" }).click();
      await expect(issue.getByLabel("Title", { exact: true })).toHaveValue("A second title");
      await issue.getByRole("button", { name: "Cancel", exact: true }).click();

      await issue.locator(".jira-header-search__more-menu summary").click();
      await issue.getByRole("menuitem", { name: /Close issue/ }).click();
      const confirm = issue.getByRole("button", { name: "Close issue", exact: true });
      await reachableOverKeyboard(page, confirm, "github-issue-close");
      await confirm.click();
      await expect(issue.getByText("Closed", { exact: true })).toBeVisible();
      await screenshot(page, "github-issue-closed");
      expect(sent).toHaveLength(3);
      await noSidewaysScroll(page);
      assertNoErrors(page);
    } finally {
      await page.close();
      await mock.close();
    }
  });

  test(`reruns a GitHub Actions run after a confirmation at ${size.width}px`, async ({ page }) => {
    const mock = await start(page, "github-pr-inbox-rich");
    const sent: Array<Record<string, unknown>> = [];
    let lose = false;
    try {
      await page.route("**/api/github/actions-catalog", (route) => {
        const query = route.request().postDataJSON();
        const access = { partial: false, repositoryWriteAccess: "confirmed" };
        const workflow = { id: 16, name: "Deploy", state: "active" };
        return route.fulfill({
          json:
            query.kind === "workflows"
              ? { kind: "workflows", items: [workflow], ...access }
              : query.kind === "runs"
                ? { kind: "runs", items: [run], ...access }
                : { kind: "attempt", run, attempt: 2, state: "failure", jobs: [], ...access },
        });
      });
      await page.route("**/api/github/actions-command", (route) => {
        const body = route.request().postDataJSON();
        sent.push(body);
        if (!body.confirmation) {
          const target = {
            ...{ action: body.action, repository: body.repository, runId: run.id, attempt: run.attempt },
            ...{ headSha: run.headSha, workflowId: run.workflowId, workflow: "Deploy", branch: run.branch },
            ...{ headRepository: body.repository, account: "mock-user", host: "api.github.com" },
            ...{ event: "push", actor: "mock-user" },
          };
          return route.fulfill({ json: { kind: "preview", target, confirmation: "preview-token" } });
        }
        return lose ? route.abort() : route.fulfill({ json: { kind: "pending", operationId: "op-1" } });
      });
      await page.setViewportSize(size);
      await openApp(page, mock);
      await openInboxTab(page, "Actions");
      const actions = page.locator(".github-actions-pane");
      await actions
        .getByRole("textbox", { name: /Repository/ })
        .or(actions.locator("input").first())
        .first()
        .fill("mock-org/strideterm");
      await actions.getByRole("button", { name: "Load workflows" }).click();
      await actions.getByRole("button", { name: "Find runs" }).click();
      await actions.getByRole("button", { name: "Deploy on main" }).click();
      await expect(actions.getByRole("heading", { name: "Run workflow" })).toHaveCount(0);
      const rerun = actions.getByRole("button", { name: "Rerun failed jobs" });
      await rerun.click();
      const confirmation = actions.getByLabel("Confirm GitHub Actions command");
      for (const value of ["Deploy", "main", "A rerun can repeat a deployment"])
        await expect(confirmation).toContainText(value);
      const confirm = confirmation.getByRole("button", { name: "Confirm rerun" });
      await screenshot(page, "github-rerun-confirm", confirmation);
      await reachableOverKeyboard(page, confirm, "github-rerun");
      await confirm.click();
      const accepted = actions.getByText("GitHub accepted the rerun.");
      await expect.poll(() => sent.length).toBe(2);
      await expect(accepted).toHaveCount(0);
      await page.evaluate(() => {
        const app = (document.querySelector("#app") as unknown as { __vue_app__: AppWithPinia }).__vue_app__;
        const store = app.config.globalProperties.$pinia._s.get("app")!;
        const outcome = { operationId: "op-1", kind: "github-actions-command", result: { kind: "accepted" } };
        const profileId = store.payload.appState.activeProfileId || "default";
        // The store tracks the payload as a whole, as a broadcast replaces it.
        store.payload = {
          ...store.payload,
          operations: { running: [], lastResults: [{ ...outcome, profileId, finishedAt: new Date().toISOString() }] },
        };
      });
      await expect(accepted).toBeVisible();
      await screenshot(page, "github-rerun-accepted", accepted);

      lose = true;
      await actions.getByRole("button", { name: "Deploy on main" }).click();
      await rerun.click();
      await confirm.click();
      const lost = actions.getByText("The request may have reached GitHub.");
      await expect(lost).toBeVisible();
      await expect(rerun).toHaveCount(0);
      await screenshot(page, "github-rerun-lost", lost);
      expect(sent).toHaveLength(4);
      await noSidewaysScroll(page);
      assertNoErrors(page);
    } finally {
      await page.close();
      await mock.close();
    }
  });

  test(`retries a GitLab pipeline after a confirmation at ${size.width}px`, async ({ page }) => {
    const mock = await start(page, "gitlab-mr-inbox-rich", (state) => {
      state.__gitlabProjectPipelines = { projects: [project], pipelines: [pipeline], jobs: [], jobLogs: {} };
    });
    const sent: unknown[] = [];
    try {
      await answerOnce(page, "**/api/gitlab/project-pipelines/retry", sent, () => ({ pipeline }));
      await page.setViewportSize(size);
      await openApp(page, mock);
      await openInboxTab(page, "CI/CD");
      const catalog = page.locator(".gitlab-project-pipelines");
      await catalog.getByRole("button", { name: "Find projects" }).click();
      await catalog.getByRole("button", { name: "GitLab project" }).click();
      await page.getByRole("option", { name: /acme\/platform\/payments/ }).click();
      await catalog.getByRole("button", { name: "Refresh" }).click();
      await catalog.locator('button[title="Show jobs for pipeline #55"]').click();
      await expect(catalog.getByRole("heading", { name: "Run pipeline" })).toHaveCount(0);
      for (const outcome of ["GitLab returned the updated pipeline state.", "The request may have reached GitLab."]) {
        // The list reloads after a retry and folds the pipeline again.
        const retry = catalog.getByRole("button", { name: "Retry pipeline" });
        if (!(await retry.isVisible())) await catalog.locator('button[title="Show jobs for pipeline #55"]').click();
        await retry.click();
        const confirm = catalog.getByRole("button", { name: "Confirm retry" });
        const question = catalog.locator(".pipeline-catalogue__confirm");
        for (const value of ["#55", "feature/payments", "A retry can repeat a deployment"])
          await expect(question).toContainText(value);
        await screenshot(page, "gitlab-retry-confirm", question);
        await reachableOverKeyboard(page, confirm, "gitlab-retry");
        await confirm.click();
        const message = catalog.getByText(outcome);
        await expect(message).toBeInViewport();
        await screenshot(
          page,
          outcome.startsWith("GitLab returned") ? "gitlab-retry-accepted" : "gitlab-retry-lost",
          message,
        );
      }
      expect(sent).toHaveLength(2);
      await noSidewaysScroll(page);
      assertNoErrors(page);
    } finally {
      await page.close();
      await mock.close();
    }
  });

  test(`follows a GitHub pull request from a phone at ${size.width}px`, async ({ page }) => {
    const mock = await start(page, "github-pr-inbox-rich");
    const sent: unknown[] = [];
    try {
      await page.route("**/api/github/pull-request-lookup", (route) =>
        route.fulfill({
          json: {
            prKey: "gh-1:mock-org/strideterm:42",
            repository: "mock-org/strideterm",
            number: 42,
            title: "Sample pull request",
            state: "open",
            webUrl: "https://github.com/mock-org/strideterm/pull/42",
            followed: false,
          },
        }),
      );
      await answerOnce(page, "**/api/github/pull-requests/follow", sent, () => ({ followed: true }));
      await page.setViewportSize(size);
      await openApp(page, mock);
      await page.getByRole("button", { name: "Open actions menu" }).click();
      await page.getByRole("button", { name: "Find pull request" }).click();
      await page.getByLabel("Pull request reference").fill("mock-org/strideterm#42");
      await page.getByLabel("Pull request reference").press("Enter");
      const follow = page.getByRole("button", { name: "Follow PR", exact: true });
      await follow.scrollIntoViewIfNeeded();
      await follow.click();
      const unfollow = page.getByRole("button", { name: "Unfollow PR", exact: true });
      await expect(unfollow).toBeVisible();
      await screenshot(page, "github-follow", unfollow);
      await unfollow.click();
      const lost = page.getByText("The change may have been saved.").first();
      await expect(lost).toBeVisible();
      await screenshot(page, "github-follow-lost");
      expect(sent).toHaveLength(2);
      await noSidewaysScroll(page);
      assertNoErrors(page);
    } finally {
      await page.close();
      await mock.close();
    }
  });

  test(`follows a GitLab merge request from a phone at ${size.width}px`, async ({ page }) => {
    const mock = await start(page, "gitlab-mr-inbox-rich");
    const sent: unknown[] = [];
    try {
      await answerOnce(page, "**/api/gitlab/merge-requests/follow", sent, () => ({
        followed: true,
        prKey: "gl-1:101:7",
        projectId: 101,
        iid: 7,
        webUrl: `${project.webUrl}/-/merge_requests/7`,
      }));
      await page.setViewportSize(size);
      await openApp(page, mock);
      const reference = page.locator(".azure-inbox__open-ref-input");
      await reference.fill("acme/platform/payments!7");
      const account = page.getByTestId("open-ref-connection");
      if (await account.isVisible()) {
        await account.click();
        await page
          .getByRole("listbox")
          .getByRole("option", { name: /Work GitLab/ })
          .click();
      }
      const follow = page.getByRole("button", { name: "Follow MR", exact: true });
      await follow.click();
      const unfollow = page.getByRole("button", { name: "Unfollow MR", exact: true });
      await expect(unfollow).toBeVisible();
      await screenshot(page, "gitlab-follow", unfollow);
      await unfollow.click();
      const lost = page.getByText("The change may have been saved.").first();
      await expect(lost).toBeVisible();
      await screenshot(page, "gitlab-follow-lost");
      expect(sent).toHaveLength(2);
      await noSidewaysScroll(page);
      assertNoErrors(page);
    } finally {
      await page.close();
      await mock.close();
    }
  });

  test(`adds pull request labels, assignees and a reviewer from a phone at ${size.width}px`, async ({ page }) => {
    const git = JSON.parse(await readFile(new URL("../fixtures/mobile-git.json", import.meta.url), "utf8"));
    const mock = await start(page, "github-pr-inbox-rich", (state) => {
      const workspace = structuredClone(git.appState.workspaces[0]);
      const snapshot = git.git.workspaces[workspace.id];
      workspace.githubPullRequestLinks = [
        {
          rootPath: snapshot.rootPath || workspace.cwd,
          connectionId: "gh-1",
          origin: "https://github.com",
          repository: "example/web-app",
          number: 42,
          sourceRepository: "example/web-app",
          sourceBranch: snapshot.branch,
          targetBranch: "main",
          state: "open",
          draft: false,
        },
      ];
      snapshot.upstream = `origin/${snapshot.branch}`;
      state.appState.workspaces.push(workspace);
      state.appState.profiles[0].workspaceIds.push(workspace.id);
      state.appState.profiles[0].projectIds.push(workspace.id);
      state.appState.activeWorkspaceId = workspace.id;
      state.appState.activeProjectId = workspace.id;
      state.workspace = git.workspace;
      state.git = git.git;
    });
    const sent: Array<Record<string, unknown>> = [];
    try {
      for (const [path, field] of [
        ["labels", "labels"],
        ["assignees", "assignees"],
        ["request-reviewer", "reviewer"],
      ]) {
        await page.route(`**/api/github/pull-requests/${path}`, (route) => {
          const body = route.request().postDataJSON();
          sent.push(body);
          if (body.confirmation)
            return path === "labels" ? route.abort() : route.fulfill({ json: { kind: "applied" } });
          const preview = { kind: "preview", confirmation: "preview", account: "mock-user" };
          return route.fulfill({
            json: { ...preview, repository: "example/web-app", number: 42, [field]: body[field] },
          });
        });
      }
      // The tab is picked at desktop width; the narrow layout is what gets used.
      await openApp(page, mock);
      await page.locator('[data-role="tab-strip"] button.tab[data-view-id="git:ws-app"]').click();
      const view = page.locator(".git-view");
      await expect(view).toBeVisible();
      await view.getByText("Pull Request", { exact: true }).filter({ visible: true }).first().click();
      await page.setViewportSize(size);
      for (const [card, fill, confirm, done] of [
        ["Add GitHub labels", "bug", "Confirm labels", "The change may have reached GitHub."],
        ["Add GitHub assignees", "mock-user", "Confirm assignees", "Assignees added."],
        ["Request a GitHub review", "reviewer-one", "Confirm review request", "Review requested from reviewer-one."],
      ]) {
        const details = view.locator(".git-pr-meta-card", { hasText: card });
        await details.locator("summary").click();
        await details.getByRole("textbox").fill(fill);
        await details.getByRole("button", { name: /^Preview/ }).click();
        const submit = details.getByRole("button", { name: confirm });
        await reachableOverKeyboard(page, submit, `github-pr-${confirm.split(" ")[1]}`);
        await submit.click();
        await expect(details.getByText(done)).toBeVisible();
        await screenshot(page, `github-pr-${confirm.split(" ")[1]}-result`, details.getByText(done));
      }
      expect(sent).toHaveLength(6);
      await noSidewaysScroll(page);
      assertNoErrors(page);
    } finally {
      await page.close();
      await mock.close();
    }
  });
}
