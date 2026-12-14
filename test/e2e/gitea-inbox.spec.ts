import { expect, test, type Locator } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { assertNoErrors, openApp, pickOption } from "./helpers.js";

const connectionId = "gitea-test";
const hostUrl = "https://forge.example.test/git";
const repository = "team/service";
const prKey = `${connectionId}:${repository}:7`;
const preview = {
  fileName: "attachment.png",
  contentType: "image/png",
  size: 68,
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jwAoAAAAASUVORK5CYII=",
};

function startGiteaMock() {
  return startMockServer({
    fixture: "github-pr-inbox-rich",
    patchState(state) {
      const workspace = state.appState.workspaces.find((item: { kind: string }) => item.kind === "github");
      workspace.kind = "gitea";
      workspace.name = "Gitea";
      workspace.source = "manual";
      workspace.pluginId = "";
      state.workspace = workspace;
      const connection = {
        id: connectionId,
        profileId: workspace.profileId || "default",
        label: "Development Gitea",
        hostUrl,
        currentUserLogin: "developer",
        enabled: true,
        status: "ok",
      };
      const old = state.github.inbox.recentlyUpdated[0];
      const pull = {
        ...old,
        provider: "gitea",
        connectionId,
        profileId: connection.profileId,
        prKey,
        hostUrl,
        hasAttention: false,
        repository: { id: "17", name: "service", fullName: repository },
        pullRequest: {
          ...old.pullRequest,
          title: "Refactor Gitea integration",
          number: 7,
          id: 7,
          state: "open",
          webUrl: `${hostUrl}/${repository}/pulls/7`,
        },
      };
      state.appState.settings.integrations.gitea = { enabled: true, connections: [connection] };
      state.gitea = {
        connections: [connection],
        inbox: { recentlyUpdated: [pull], needsAttention: [], needsMyReview: [], myPullRequests: [pull] },
        pullRequests: { [prKey]: pull },
      };
    },
  });
}

test("Gitea inbox supports a pull request, issue edits, Actions and a project board", async ({ page }) => {
  const mock = await startGiteaMock();
  let issue = {
    id: 8,
    number: 8,
    title: "Improve Gitea settings",
    body: "Description",
    state: "open",
    user: { login: "developer" },
    labels: [],
    repositoryName: repository,
    html_url: `${hostUrl}/${repository}/issues/8`,
    assets: [{ id: 21, uuid: "187a713a-e481-4fea-9f22-3a567be97c04", name: preview.fileName, size: preview.size }],
  };
  const observed: string[] = [];
  const attempts: Array<{ attempt?: number; expectedAttempt?: number }> = [];
  let cancelPending = true;
  let issueColumnId = 2;
  const actionRun = () => ({
    id: 32,
    run_attempt: 2,
    display_title: "Check the change",
    head_branch: "main",
    head_sha: "a".repeat(40),
    path: ".gitea/workflows/check.yml",
    event: "workflow_dispatch",
    started_at: "2026-03-17T10:00:00Z",
    status: cancelPending ? "queued" : "completed",
    conclusion: cancelPending ? "" : "cancelled",
  });
  try {
    await page.route("**/api/gitea/request", async (route) => {
      const request = route.request().postDataJSON();
      observed.push(request.operation);
      switch (request.operation) {
        case "repositories":
          return route.fulfill({ json: { repositories: [{ fullName: repository }], partial: false } });
        case "issues":
          return route.fulfill({ json: { items: [issue], partial: false } });
        case "issue":
          return route.fulfill({ json: { issue, comments: [] } });
        case "get-issue-attachment":
          expect(request).toMatchObject({ number: 8, attachmentId: 21, repository, connectionId });
          return route.fulfill({ json: preview });
        case "labels":
          return route.fulfill({ json: { items: [] } });
        case "edit-issue":
          issue = { ...issue, title: request.title };
          return route.fulfill({ json: issue });
        case "actions":
          return route.fulfill({
            json: {
              enabled: true,
              partial: false,
              canCancel: true,
              supportsAttempts: true,
              workflows: [{ id: "check.yml", name: "Check" }],
              runs: [actionRun()],
            },
          });
        case "run-detail":
          expect(request).toMatchObject({ runId: 32, expectedHeadSha: "a".repeat(40), repository, connectionId });
          attempts.push({ attempt: request.attempt, expectedAttempt: request.expectedAttempt });
          return route.fulfill({
            json: {
              run: { ...actionRun(), run_attempt: request.attempt ?? 2 },
              partial: false,
              jobs: [
                {
                  id: request.attempt === 1 ? 52 : 53,
                  name: "verify",
                  status: "completed",
                  conclusion: "success",
                  steps: [{ name: "Run tests", status: "completed", conclusion: "success" }],
                },
              ],
            },
          });
        case "job-log":
          expect(request).toMatchObject({
            runId: 32,
            jobId: request.attempt === 1 ? 52 : 53,
            repository,
            connectionId,
          });
          return route.fulfill({ json: { text: `Tests passed in attempt ${request.attempt}`, truncated: false } });
        case "cancel-run":
          expect(request).toMatchObject({
            runId: 32,
            expectedAttempt: 2,
            expectedHeadSha: "a".repeat(40),
            repository,
            connectionId,
          });
          cancelPending = false;
          return route.fulfill({ json: { ok: true } });
        case "dispatch":
          expect(request).toMatchObject({
            workflow: "check.yml",
            ref: "main",
            repository,
            connectionId,
            inputs: { region: "dispatch-value" },
          });
          return route.fulfill({ json: { ok: true } });
        case "projects":
          return route.fulfill({
            json: {
              available: true,
              items: [{ id: 4, title: "Roadmap" }],
              webUrl: `${hostUrl}/${repository}/projects`,
            },
          });
        case "project":
          return route.fulfill({
            json: {
              project: { id: 4, title: "Roadmap" },
              columns: [
                { id: 2, title: "Todo", items: issueColumnId === 2 ? [issue] : [] },
                { id: 3, title: "Done", items: issueColumnId === 3 ? [issue] : [] },
              ],
              partial: false,
            },
          });
        case "move-project-issue":
          expect(request).toMatchObject({ number: 8, columnId: 3, projectId: 4, repository, connectionId });
          issueColumnId = request.columnId;
          return route.fulfill({ json: { ok: true } });
        default:
          return route.fulfill({ json: { ok: true } });
      }
    });
    await openApp(page, mock);
    await expect(page.getByText("Refactor Gitea integration")).toBeVisible();
    await expect(page.getByRole("button", { name: "Add connection", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Issues", exact: true }).click();
    await page.getByRole("button", { name: "Open issue", exact: true }).click();
    await page.getByRole("button", { name: "Enlarge attachment.png", exact: true }).click();
    const lightbox = page.getByRole("dialog", { name: "attachment.png", exact: true });
    await expect(lightbox.getByRole("img", { name: "attachment.png" })).toHaveJSProperty("naturalWidth", 1);
    await page.keyboard.press("Escape");
    await expect(lightbox).toBeHidden();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByLabel("Title", { exact: true }).fill("Updated Gitea issue");
    await page.getByRole("button", { name: "Save issue", exact: true }).click();
    await expect(page.getByRole("heading", { name: "#8 Updated Gitea issue" })).toBeVisible();
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    const runFilters = page.getByRole("form", { name: "Find workflow runs" });
    await runFilters.getByLabel("Branch", { exact: true }).fill("main");
    await runFilters.getByLabel("Event", { exact: true }).fill("workflow_dispatch");
    await pickOption(runFilters.getByRole("button", { name: "Filter by workflow" }), "Check");
    await pickOption(runFilters.getByRole("button", { name: "Run status" }), "Queued");
    const filteredRuns = page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname === "/api/gitea/request" && request.postDataJSON().status === "queued",
    );
    await runFilters.getByRole("button", { name: "Find runs" }).click();
    expect((await filteredRuns).postDataJSON()).toMatchObject({
      operation: "actions",
      repository,
      connectionId,
      branch: "main",
      event: "workflow_dispatch",
      workflow: "check.yml",
      status: "queued",
    });
    await runFilters.getByLabel("From (UTC)", { exact: true }).fill("2026-03-18");
    await runFilters.getByRole("button", { name: "Find runs" }).click();
    await expect(page.getByText("No workflow runs match these filters.")).toBeVisible();
    await runFilters.getByLabel("From (UTC)", { exact: true }).fill("2026-03-17");
    await runFilters.getByRole("button", { name: "Find runs" }).click();
    await expect(page.getByRole("heading", { name: "Check the change" })).toBeVisible();
    await pickOption(runFilters.getByRole("button", { name: "Run status" }), "All statuses");
    await pickOption(page.getByRole("button", { name: "Workflow", exact: true }), "Check");
    await page.getByLabel("Branch or tag", { exact: true }).fill("main");
    await page.getByLabel("Inputs (JSON)", { exact: true }).fill('{"region":"dispatch-value"}');
    await page.getByRole("button", { name: "Review dispatch", exact: true }).click();
    const dispatchReview = page.getByRole("region", { name: "Confirm Gitea workflow dispatch" });
    await expect(dispatchReview).toContainText(repository);
    await expect(dispatchReview).toContainText("region");
    await expect(dispatchReview).not.toContainText("dispatch-value");
    expect(observed).not.toContain("dispatch");
    await dispatchReview.getByRole("button", { name: "Confirm dispatch", exact: true }).click();
    await expect.poll(() => observed.includes("dispatch")).toBe(true);
    await page.getByRole("button", { name: "Review cancellation", exact: true }).click();
    expect(observed).not.toContain("cancel-run");
    await page.getByRole("button", { name: "Confirm cancellation", exact: true }).click();
    await expect(page.getByText("main · cancelled")).toBeVisible();
    await expect(page.getByRole("button", { name: "Review cancellation", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Jobs", exact: true }).click();
    await expect(page.getByText("Run tests · success")).toBeVisible();
    await expect(page.getByText("Attempt 2 of 2")).toBeVisible();
    await page.getByRole("button", { name: "Previous attempt" }).click();
    await expect(page.getByText("Attempt 1 of 2")).toBeVisible();
    await page.getByRole("button", { name: "Log", exact: true }).click();
    const jobLog = page.getByRole("region", { name: "verify log" });
    await expect(jobLog).toContainText("Tests passed in attempt 1");
    await page.getByRole("button", { name: "Next attempt" }).click();
    await expect(jobLog).toBeHidden();
    await expect(page.getByText("Attempt 2 of 2")).toBeVisible();
    expect(attempts).toEqual([{ expectedAttempt: 2 }, { attempt: 1 }, { attempt: 2 }]);
    await page.getByRole("button", { name: "Projects", exact: true }).click();
    await pickOption(page.getByRole("button", { name: "Project", exact: true }), "Roadmap");
    await expect(page.getByRole("heading", { name: "Todo", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "#8 Updated Gitea issue" })).toBeVisible();
    await pickOption(page.getByRole("button", { name: "Move #8 to column" }), "Done");
    await expect(
      page
        .locator("section")
        .filter({ has: page.getByRole("heading", { name: "Done", exact: true }) })
        .getByRole("button", { name: "#8 Updated Gitea issue" }),
    ).toBeVisible();
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("Gitea Actions uses the same toolbar typography and control heights as GitHub", async ({ page }) => {
  const [github, gitea] = await Promise.all([startMockServer({ fixture: "github-pr-inbox-rich" }), startGiteaMock()]);
  const dimensions = (control: Locator) =>
    control.evaluate((element) => {
      const { fontSize, fontFamily, fontWeight, borderRadius } = getComputedStyle(element);
      return { fontSize, fontFamily, fontWeight, borderRadius, height: element.getBoundingClientRect().height };
    });
  const toolbarDimensions = async (connection: Locator, action: Locator) => {
    const result = [];
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(connection).toBeVisible();
      await expect(action).toBeVisible();
      result.push([await dimensions(connection), await dimensions(action)]);
    }
    return result;
  };
  try {
    await page.route("**/api/gitea/request", async (route) => {
      const request = route.request().postDataJSON();
      await route.fulfill({
        json:
          request.operation === "repositories"
            ? { repositories: [{ fullName: repository }], partial: false }
            : { enabled: true, partial: false, workflows: [], runs: [] },
      });
    });
    await page.setViewportSize({ width: 1280, height: 844 });
    await openApp(page, github);
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    const reference = await toolbarDimensions(
      page.getByRole("button", { name: "GitHub connection for Actions" }),
      page.getByRole("button", { name: "Load workflows" }),
    );
    await page.setViewportSize({ width: 1280, height: 844 });
    await openApp(page, gitea);
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    expect(
      await toolbarDimensions(
        page.getByRole("button", { name: "Connection", exact: true }),
        page.getByRole("button", { name: "Refresh Actions", exact: true }),
      ),
    ).toEqual(reference);
    assertNoErrors(page);
  } finally {
    await page.close();
    await Promise.all([github.close(), gitea.close()]);
  }
});

test("Gitea creates an issue once and retries only failed attachments", async ({ page }) => {
  const mock = await startGiteaMock();
  const issue = {
    id: 8,
    number: 8,
    title: "Issue with attachments",
    state: "open",
    repositoryName: repository,
    labels: [],
    user: { login: "developer" },
    assets: [] as Array<{ id: number; uuid: string; name: string; size: number }>,
  };
  const uploads = new Map<string, number>();
  const observedSearches: Array<Record<string, unknown>> = [];
  const files = (...names: string[]) =>
    names.map((name) => ({
      name,
      mimeType: "text/plain",
      buffer: Buffer.from(name),
    }));
  let created = 0;
  try {
    await page.route("**/api/gitea/request", async (route) => {
      const request = route.request().postDataJSON();
      switch (request.operation) {
        case "repositories":
          return route.fulfill({ json: { repositories: [{ fullName: repository }], partial: false } });
        case "issues":
          observedSearches.push(request);
          return route.fulfill({ json: { items: created ? [issue] : [], partial: false } });
        case "issue":
          return route.fulfill({ json: { issue, comments: [] } });
        case "create-issue":
          created++;
          return route.fulfill({ json: issue });
        case "labels":
          return route.fulfill({ json: { items: [] } });
        case "milestones":
          return route.fulfill({ json: { items: [{ id: 36, title: "Next release" }] } });
        case "issue-attachment": {
          expect(request).toMatchObject({ number: 8, repository, connectionId });
          const attempts = (uploads.get(request.name) || 0) + 1;
          uploads.set(request.name, attempts);
          if (request.name.startsWith("retry") && attempts === 1)
            return route.fulfill({ status: 422, json: { error: "Upload rejected" } });
          if (request.name === "missing-uncertain.txt" && attempts === 1)
            return route.fulfill({ status: 503, json: { error: "Connection lost" } });
          const id = issue.assets.length + 1;
          const asset = {
            id,
            uuid: `187a713a-e481-4fea-9f22-${String(id).padStart(12, "0")}`,
            name: request.name,
            size: Buffer.from(request.base64, "base64").length,
          };
          issue.assets.push(asset);
          if (request.name === "reconciled.txt" && attempts === 1)
            return route.fulfill({ status: 503, json: { error: "Connection lost" } });
          return route.fulfill({ json: asset });
        }
        default:
          return route.fulfill({ json: { ok: true } });
      }
    });
    await openApp(page, mock);
    await page.getByRole("button", { name: "Issues", exact: true }).click();
    await expect(page.getByLabel("Assignee (choose repository first)", { exact: true })).toBeDisabled();
    await pickOption(page.getByRole("button", { name: "Repository", exact: true }), repository);
    await page.getByLabel("Labels", { exact: true }).fill("backend");
    await pickOption(page.getByRole("button", { name: "Milestone filter" }), "Next release");
    await page.getByLabel("Author", { exact: true }).fill("developer");
    await page.getByLabel("Assignee", { exact: true }).fill("reviewer");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect
      .poll(() => observedSearches.at(-1))
      .toMatchObject({
        connectionId,
        repository,
        labels: "backend",
        milestones: "36",
        author: "developer",
        assignee: "reviewer",
      });
    await page.getByRole("button", { name: "Clear filters", exact: true }).click();
    await expect(page.getByLabel("Labels", { exact: true })).toHaveValue("");
    await page.getByRole("button", { name: "New issue", exact: true }).click();
    await page.getByLabel("Title", { exact: true }).fill(issue.title);
    await page
      .getByLabel("Attachments", { exact: true })
      .setInputFiles(files("spec.txt", "retry-create.txt", "missing-uncertain.txt"));
    await page.getByRole("button", { name: "Create issue", exact: true }).click();
    const check = page.getByRole("button", { name: "Check missing-uncertain.txt upload", exact: true });
    await expect(check).toBeVisible();
    await page.getByRole("button", { name: "Retry attachments", exact: true }).click();
    await expect.poll(() => uploads.get("retry-create.txt")).toBe(2);
    await expect(check).toBeEnabled();
    expect(uploads.get("missing-uncertain.txt")).toBe(1);
    await check.click();
    await page.getByRole("button", { name: "Retry missing-uncertain.txt", exact: true }).click();
    await expect(page.getByRole("heading", { name: "#8 Issue with attachments" })).toBeVisible();
    await page
      .getByLabel("Attach files", { exact: true })
      .setInputFiles(files("notes.txt", "retry-existing.txt", "reconciled.txt"));
    await page.getByRole("button", { name: "Retry retry-existing.txt", exact: true }).click();
    await expect(page.getByRole("link", { name: "retry-existing.txt" })).toBeVisible();
    await expect(page.getByRole("link", { name: "reconciled.txt" })).toBeVisible();
    expect(created).toBe(1);
    expect(Object.fromEntries(uploads)).toEqual({
      "spec.txt": 1,
      "retry-create.txt": 2,
      "missing-uncertain.txt": 2,
      "notes.txt": 1,
      "retry-existing.txt": 2,
      "reconciled.txt": 1,
    });
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("Gitea inbox on a phone opens issues and links to Projects on older instances", async ({ page }) => {
  const mock = await startGiteaMock();
  const issue = {
    id: 11,
    number: 11,
    repositoryName: repository,
    title: "Test a mobile issue",
    state: "open",
    body: "Issue details from Gitea",
    user: { login: "developer" },
    html_url: `${hostUrl}/${repository}/issues/11`,
  };
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.route("**/api/gitea/request", async (route) => {
      const request = route.request().postDataJSON();
      switch (request.operation) {
        case "repositories":
          return route.fulfill({ json: { repositories: [{ fullName: repository }], partial: false } });
        case "issues":
          return route.fulfill({ json: { items: [issue], partial: false } });
        case "issue":
          expect(request).toMatchObject({ number: 11, repository, connectionId });
          return route.fulfill({ json: { issue, comments: [] } });
        case "labels":
          return route.fulfill({ json: { items: [] } });
        case "projects":
          return route.fulfill({ json: { available: false, webUrl: `${hostUrl}/${repository}/projects` } });
        default:
          return route.fulfill({ json: { ok: true } });
      }
    });
    await openApp(page, mock);
    await expect(page.getByText("Refactor Gitea integration")).toBeVisible();
    const tabs = page.locator(".azure-inbox__tabs-trigger");
    await tabs.click();
    await page.getByRole("button", { name: "Issues", exact: true }).click();
    await page.getByRole("button", { name: "Open issue", exact: true }).click();
    await expect(page.getByRole("heading", { name: "#11 Test a mobile issue" })).toBeVisible();
    await expect(page.getByText("Issue details from Gitea")).toBeVisible();
    await tabs.click();
    await page.getByRole("button", { name: "Projects", exact: true }).click();
    await expect(page.getByRole("button", { name: /open projects/i })).toBeVisible();
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});
