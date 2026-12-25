import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

test("implements a Jira issue on a GitHub branch from a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const mock = await startMockServer({
    fixture: "github-pr-inbox-rich",
    patchState(state) {
      Object.assign(state.appState.workspaces[0], { kind: "jira", name: "Jira", connectionId: "jira-1" });
      state.workspace.workspace = state.appState.workspaces[0];
      state.appState.tabTemplates = [{ id: "codex", title: "Codex", command: "codex" }];
      state.meta.capabilities = { ...state.meta.capabilities, issueDevelopment: true };
    },
  });
  const issue = {
    ref: { connectionId: "jira-1", issueId: "1001", issueKey: "ENG-1" },
    summary: "Fix login",
    status: "Open",
    description: "A session expires too soon.",
    attachments: [],
    links: [],
  };
  const submissions: unknown[] = [];
  try {
    await page.route("**/api/jira/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      let json: unknown = [];
      switch (path) {
        case "/api/jira/connections":
          json = [
            {
              id: "jira-1",
              label: "Engineering",
              profileId: "default",
              enabled: true,
              webUrl: "https://jira.example",
              deployment: "data-center",
              accountPurpose: "personal",
            },
          ];
          break;
        case "/api/jira/my-issues":
          json = { issues: [] };
          break;
        case "/api/jira/search":
          json = [issue];
          break;
        case "/api/jira/issue":
          json = issue;
          break;
        case "/api/jira/development/start":
          submissions.push(route.request().postDataJSON());
          json = { started: true, operationId: "op-jira", replayed: false };
          break;
      }
      return route.fulfill({ json });
    });
    await page.route("**/api/github/quickfix/list-repos", (route) =>
      route.fulfill({
        json: {
          repositories: [
            {
              owner: "acme",
              name: "web",
              fullName: "acme/web",
              remoteUrl: "https://github.com/acme/web.git",
              defaultBranch: "main",
            },
          ],
        },
      }),
    );
    await page.route("**/api/github/quickfix/list-branches", (route) =>
      route.fulfill({ json: { branches: ["main"] } }),
    );
    await openApp(page, mock);
    await page.getByText("Fix login", { exact: true }).filter({ visible: true }).first().click();
    await page.getByRole("button", { name: "Start development" }).filter({ visible: true }).first().click();
    const dialog = page.getByRole("dialog", { name: /Start development/ });
    await dialog.getByRole("tab", { name: "Implement", exact: true }).click();
    await dialog.getByRole("button", { name: "Start development" }).click();
    await expect.poll(() => submissions.length).toBe(1);
    expect(submissions[0]).toMatchObject({
      jiraIssueRef: issue.ref,
      mode: "implement",
      agent: "codex",
      target: { provider: "github", owner: "acme", repo: "web", baseBranch: "main" },
    });
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});
