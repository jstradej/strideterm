import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { resolveRemoteBindHost } from "../../config/app-config.js";
import { createGiteaApi } from "../../electron/backend/gitea-api.js";
import { startRemoteServer } from "../../electron/backend/remote-server.js";
import { createRuntime } from "../../electron/backend/runtime.js";
import { assertNoErrors, openApp, pickOption } from "./helpers.js";

const instance = process.env.STRIDETERM_TEST_GITEA_URL;
const token = process.env.STRIDETERM_TEST_GITEA_AUTHOR_TOKEN;

// The page comes from page.route, so Chromium does not count it as local and would block its WebSocket to the runtime,
// which reports the created workspace.
test.use({ permissions: ["local-network-access"] });

async function findLoopbackPort() {
  const listener = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", resolve);
    });
    return (listener.address() as net.AddressInfo).port;
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}

test("searches private issues, uploads files and starts a branch through the real Gitea runtime", async ({ page }) => {
  test.skip(!instance || !token, "Requires a disposable Gitea instance and author token");
  test.setTimeout(120_000);
  const target = new URL(instance!);
  expect(["127.0.0.1", "localhost", "[::1]"]).toContain(target.hostname);
  const client = createGiteaApi().session({ hostUrl: instance! }, token!);
  const user = await client.user();
  const name = `strideterm-browser-${randomUUID().slice(0, 8)}`;
  const repository = `${user.login}/${name}`;
  const repo = client.repo(repository);
  const setup = async (target: string, method: "POST" | "DELETE", body?: unknown) => {
    const response = await fetch(`${client.host.apiBaseUrl}/${target}`, {
      method,
      redirect: "error",
      headers: { Authorization: `token ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.ok, `Gitea fixture ${method} returned ${response.status}`).toBe(true);
    await response.body?.cancel();
  };

  const root = await mkdtemp(path.join(os.tmpdir(), "strideterm-gitea-browser-"));
  const oldData = process.env.STRIDETERM_DATA_DIR;
  const oldHooks = process.env.STRIDETERM_HOOKS_DIR;
  process.env.STRIDETERM_DATA_DIR = root;
  process.env.STRIDETERM_HOOKS_DIR = path.join(root, "hooks");

  let seeded = false;
  let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
  let remote: Awaited<ReturnType<typeof startRemoteServer>> | undefined;
  try {
    await setup("user/repos", "POST", { name, private: true, auto_init: true, default_branch: "main" });
    seeded = true;
    const issue = await repo.createIssue({ title: "Browser issue fixture", body: "This issue is in Gitea." });
    const image = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jwAoAAAAASUVORK5CYII=",
      "base64",
    );
    await repo.addAttachment(issue.number, "private.png", new Blob([image], { type: "image/png" }));
    // The global search can trail issue creation on a fresh instance.
    await expect
      .poll(
        async () => {
          const { items } = await client.searchIssues({ type: "issues", state: "all", q: "Browser issue" });
          return items.some((item) => item.repository?.full_name === repository && item.number === issue.number);
        },
        { message: "Gitea should return the fixture in global issue search", timeout: 15_000 },
      )
      .toBe(true);
    runtime = await createRuntime({ userDataPath: root, deferInitialRefresh: true });
    const port = await findLoopbackPort();
    await runtime.updateSettings({
      remoteAccess: { enabled: true, host: "127.0.0.1", networkAccess: false, port, autoTunnel: false },
      notifications: { agentHook: false },
    });
    await runtime.saveGiteaConnection({ hostUrl: instance!, pat: token!, repositoryFilters: [repository] });
    const remoteSettings = runtime.getPayload().appState.settings.remoteAccess;
    expect(resolveRemoteBindHost(remoteSettings)).toBe("127.0.0.1");
    remote = await startRemoteServer({
      runtime: runtime as unknown as Parameters<typeof startRemoteServer>[0]["runtime"],
      staticRoot: root,
    });
    const { host, port: boundPort } = remote.address!;
    expect(host).toBe("127.0.0.1");
    const remoteUrl = `http://${host}:${boundPort}`;
    const viteUrl = `http://127.0.0.1:${process.env.VITE_DEV_PORT || "1421"}`;
    // Serve only renderer assets through Vite. Browser API calls and the WebSocket connect to the real runtime.
    await page.route(`${remoteUrl}/**`, async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith("/api/") || route.request().method() !== "GET") return route.continue();
      // Keep Vite's flag-style module queries (such as ?import) verbatim.
      const rendererPath = url.pathname === "/" ? "/" : url.pathname + url.search;
      const response = await route.fetch({
        url: new URL(rendererPath, viteUrl).href,
        timeout: 45_000,
      });
      await route.fulfill({ response });
    });
    await openApp(page, { url: remoteUrl, token: remoteSettings.token }, 45_000);
    const inbox = runtime.getPayload().appState.workspaces.find((workspace) => workspace.kind === "gitea");
    expect(inbox).toBeDefined();
    await page.locator(`[data-workspace-id="${inbox!.id}"]`).click();
    await page.getByRole("button", { name: "Search files, sessions and issues", exact: true }).click();
    await page
      .getByRole("group", { name: "Search in", exact: true })
      .getByRole("button", { name: "Gitea", exact: true })
      .click();
    const headerSearch = page.getByRole("searchbox", { name: "Search Gitea", exact: true });
    await headerSearch.fill("Browser issue");
    await headerSearch.press("Enter");
    await expect(page.getByRole("button", { name: /Browser issue fixture/ })).toBeVisible();
    await headerSearch.press("Escape");
    await page.getByRole("button", { name: "Issues", exact: true }).click();
    await pickOption(page.getByRole("button", { name: "Repository", exact: true }), repository);
    await page.getByRole("button", { name: "New issue", exact: true }).click();
    await page.getByLabel("Title", { exact: true }).fill("Created with attachments in the browser");
    await page
      .getByLabel("Attachments", { exact: true })
      .setInputFiles(
        ["outline.txt", "notes.txt"].map((name) => ({ name, mimeType: "text/plain", buffer: Buffer.from(name) })),
      );
    await page.getByRole("button", { name: "Create issue", exact: true }).click();
    await expect(page.getByRole("link", { name: "notes.txt", exact: true })).toBeVisible();
    const createdIssue = (await repo.issues({ state: "open", type: "issues" })).items.find(
      (item) => item.title === "Created with attachments in the browser",
    );
    expect(createdIssue?.assets?.map((asset) => asset.name).sort()).toEqual(["notes.txt", "outline.txt"]);
    await page.getByRole("button", { name: "Close issue details", exact: true }).click();
    await page
      .locator("article.gitea-workspace__row")
      .filter({ has: page.getByRole("heading", { name: "Browser issue fixture", exact: true }) })
      .getByRole("button", { name: "Open issue", exact: true })
      .click();
    await expect(page.getByText("This issue is in Gitea.")).toBeVisible();
    await page.getByRole("button", { name: "Enlarge private.png", exact: true }).click();
    const imageDialog = page.getByRole("dialog", { name: "private.png", exact: true });
    await expect(imageDialog.getByRole("img")).toHaveJSProperty("naturalWidth", 1);
    await imageDialog.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByLabel("Title", { exact: true }).fill("Changed from the real browser");
    await page.getByRole("button", { name: "Save issue", exact: true }).click();
    await expect(page.getByRole("heading", { name: `#${issue.number} Changed from the real browser` })).toBeVisible();
    expect((await repo.issue(issue.number)).title).toBe("Changed from the real browser");
    await page.getByRole("button", { name: "Start development", exact: true }).click();
    await page.getByPlaceholder("my-branch-name", { exact: true }).fill("browser-issue");
    await pickOption(page.getByRole("button", { name: "Agent", exact: true }), "Create without an agent");
    const create = page.getByRole("button", { name: "Create workspace", exact: true });
    await expect(create).toBeEnabled({ timeout: 15_000 });
    await create.click();
    const linkedWorkspace = () =>
      runtime!.getPayload().appState.workspaces.find((workspace) => workspace.giteaIssue?.number === issue.number);
    await expect.poll(linkedWorkspace, { timeout: 25_000 }).toMatchObject({
      giteaIssue: { repository, title: "Changed from the real browser" },
      quickfix: { repositoryName: repository },
    });
    await expect(page.locator(`[data-workspace-id="${linkedWorkspace()!.id}"]`)).toContainText("browser-issue");
    assertNoErrors(page);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.close();
    try {
      await remote?.close();
      await runtime?.stop();
      if (seeded) await setup(`repos/${repository}`, "DELETE");
    } finally {
      if (oldData === undefined) delete process.env.STRIDETERM_DATA_DIR;
      else process.env.STRIDETERM_DATA_DIR = oldData;
      if (oldHooks === undefined) delete process.env.STRIDETERM_HOOKS_DIR;
      else process.env.STRIDETERM_HOOKS_DIR = oldHooks;
      await rm(root, { force: true, recursive: true, maxRetries: 5 });
    }
  }
});
