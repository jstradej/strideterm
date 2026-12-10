/* eslint-disable @typescript-eslint/no-explicit-any -- the mocked bridge is patched into page-side objects whose types the test cannot import */
// The mocked desktop gh bridge: the web e2e runs on the remote transport, so the desktop-only methods are patched in.
import { test, expect, type Page } from "@playwright/test";
import { deflateSync } from "node:zlib";
import { startMockServer } from "../mock-server.js";
import { openApp, pickOption } from "./helpers.js";

const UUID_A = "0a1b2c3d-1111-4222-8333-444455556666";
const UUID_B = "9f8e7d6c-1111-4222-8333-444455556666";
const UUID_C = "5a5a5a5a-1111-4222-8333-444455556666";

function crc32(buf: Buffer): number {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
function makePng(width: number, height: number, [r, g, b]: number[]): Buffer {
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x++) {
      const shade = 0.55 + 0.45 * ((x + y) / (width + height));
      row[1 + x * 3] = Math.round(r * shade);
      row[2 + x * 3] = Math.round(g * shade);
      row[3 + x * 3] = Math.round(b * shade);
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const shotA = makePng(320, 200, [70, 130, 220]);
const shotB = makePng(320, 200, [220, 120, 70]);

type Platform = "darwin" | "win32" | "linux";
const status = (reason: string, platform: Platform = "darwin") => ({
  ok: reason === "ok",
  reason,
  platform,
  host: "github.com",
  minVersion: "2.99.0",
  connectionLogin: "mock-user",
  ...(reason === "ok" ? { version: "2.103.3", ghLogin: "mock-user" } : {}),
  ...(reason === "wrong-account" ? { version: "2.103.3", ghLogin: "someone-else" } : {}),
  ...(reason === "too-old" ? { version: "2.80.1" } : {}),
});

async function patchApi(page: Page, answer: unknown) {
  await page.evaluate((initial) => {
    const pinia = (document.querySelector("#app") as any).__vue_app__.config.globalProperties.$pinia;
    const store = pinia._s.get("app");
    const api = store.getApi();
    const w = window as any;
    w.__gh = { status: initial, calls: [], handlers: [] as Array<(o: unknown) => void>, create: [] as unknown[] };
    api.getGitHubCliStatus = async (payload: unknown) => {
      w.__gh.calls.push(["status", payload]);
      await new Promise((r) => setTimeout(r, 150));
      return w.__gh.status;
    };
    api.updateGitHubIssue = async () => ({ state: "uncertain" });
    api.createGitHubIssue = async (payload: any) => {
      w.__gh.create.push(payload);
      return {
        state: "created",
        issue: {
          provider: "github",
          connectionId: payload.connectionId,
          repository: payload.repository,
          id: "9001",
          number: 77,
          title: payload.title,
          state: "open",
          url: `https://github.com/${payload.repository}/issues/77`,
          updatedAt: "2026-12-09T10:00:00Z",
        },
      };
    };
    api.addGitHubIssueAttachments = async (payload: any) => {
      w.__gh.calls.push(["upload", payload.files.map((f: any) => f.name)]);
      w.__gh.names = payload.files.map((f: any) => f.name);
      return { operationId: "op-test" };
    };
    api.onOperationFinished = (handler: (o: unknown) => void) => {
      w.__gh.handlers.push(handler);
      return () => undefined;
    };
    w.__gh.running = (step: string) => {
      store.payload.operations = {
        running: [
          {
            operationId: "op-test",
            kind: "github-issue-attachments",
            profileId: "default",
            step,
            startedAt: new Date().toISOString(),
          },
        ],
        lastResults: [],
      };
    };
    w.__gh.finish = (files: unknown[]) => {
      store.payload.operations = { running: [], lastResults: [] };
      const outcome = {
        operationId: "op-test",
        kind: "github-issue-attachments",
        profileId: "default",
        finishedAt: new Date().toISOString(),
        result: { repository: "mock-org/web-app", issueNumber: 77, files },
      };
      for (const h of w.__gh.handlers) h(outcome);
    };
  }, answer);
}

async function mockIssueSearch(page: Page, { withComments = true } = {}) {
  await page.route("**/api/github/issue-search", (route) =>
    route.fulfill({
      json: {
        exact: true,
        partial: false,
        issues: [
          {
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
            body: `The login button jumps on Safari.\n\n![login error](https://github.com/user-attachments/assets/${UUID_A})\n\nRecording: https://github.com/user-attachments/assets/${UUID_C}\n`,
            ...(withComments
              ? {
                  discussion: {
                    total: 1,
                    state: "complete",
                    comments: [
                      {
                        id: "c1",
                        author: "reviewer",
                        createdAt: "2026-12-02T10:00:00Z",
                        url: "https://github.com/mock-org/web-app/issues/77#c1",
                        body: `Same here:\n<img alt="second view" src="https://github.com/user-attachments/assets/${UUID_B}" />`,
                      },
                    ],
                  },
                }
              : {}),
          },
        ],
      },
    }),
  );
  await page.route("**/api/github/issue-attachment", async (route) => {
    const { assetUrl } = route.request().postDataJSON();
    const bytes = assetUrl.includes(UUID_A) ? shotA : shotB;
    if (assetUrl.includes(UUID_C))
      return route.fulfill({
        json: { state: "error", code: "not-image", message: "This attachment is not an image." },
      });
    await route.fulfill({
      json: { state: "ok", contentType: "image/png", size: bytes.length, data: bytes.toString("base64") },
    });
  });
}

async function openGitHubPanel(page: Page, mobile: boolean) {
  const chip = page.locator("button.jira-header-search__chip");
  const panel = page.locator(".jira-header-search__panel");
  const input = mobile ? panel.getByRole("searchbox") : page.locator(".jira-header-search__field input");
  if (mobile) await chip.click();
  else await input.focus();
  const source = panel.getByRole("button", { name: "Issue source" });
  if (await source.count()) await pickOption(source, "GitHub");
  return { panel, input };
}

const sizes = [
  { name: "d1280", width: 1280, height: 800, mobile: false },
  { name: "p390", width: 390, height: 844, mobile: true },
];

for (const size of sizes) {
  for (const theme of ["dark"] as const) {
    test.describe(`${size.name}-${theme}`, () => {
      test.use({ viewport: { width: size.width, height: size.height }, isMobile: size.mobile, hasTouch: size.mobile });
      let mock: Awaited<ReturnType<typeof startMockServer>>;
      test.beforeAll(async () => {
        mock = await startMockServer({ fixture: "github-pr-inbox-rich" });
      });
      test.afterAll(async () => {
        await mock?.close();
      });

      async function start(page: Page, st: unknown) {
        await page.route("**/api/jira/**", (route) =>
          route.fulfill({
            json: new URL(route.request().url()).pathname === "/api/jira/connections" ? [] : { issues: [], nudged: 0 },
          }),
        );
        await page.route("**/api/github/quickfix/list-repos", (route) => route.fulfill({ json: [] }));
        await mockIssueSearch(page);
        await openApp(page, mock);
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await patchApi(page, st);
        const opened = await openGitHubPanel(page, size.mobile);
        return opened;
      }

      test("form with files and gh ok, upload progress, partial failure and retry", async ({ page }) => {
        const { panel } = await start(page, status("ok"));
        await panel.getByRole("button", { name: "New issue" }).click();
        await panel.getByLabel("Repository").fill("mock-org/web-app");
        await panel.getByLabel("Title").fill("Login button misaligned on Safari");
        await panel.getByRole("button", { name: "Add files" }).click();
        await expect(panel.getByTestId("gh-attachments-status")).toContainText(
          "mock-user · ready for images and videos",
        );
        await panel.locator('input[type="file"]').setInputFiles([
          { name: "login error.png", mimeType: "image/png", buffer: shotA },
          { name: "second #2 view.png", mimeType: "image/png", buffer: shotB },
          { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") },
          { name: "fake.png", mimeType: "image/png", buffer: Buffer.from("not really a png") },
        ]);
        // gh attaches only images and videos: a text file is offered for the description instead, and the form stays.
        await page.getByRole("button", { name: "Insert into description" }).click();
        await expect(panel.getByLabel("Title")).toHaveValue("Login button misaligned on Safari");
        await expect(panel.locator(".gh-attach__file")).toHaveCount(3);
        await panel.getByRole("button", { name: "Create issue" }).click();
        await expect(panel.getByText("mock-org/web-app#77")).toBeVisible();
        await page.waitForFunction(() => (window as any).__gh.calls.some((c: any[]) => c[0] === "upload"));
        await page.evaluate(() => (window as any).__gh.running("2/2 u"));
        await expect(panel.locator(".gh-attach__progress")).toBeVisible();
        await page.evaluate(() =>
          (window as any).__gh.finish([
            { name: "login error.png", state: "uploaded" },
            { name: "second #2 view.png", state: "failed", message: "HTTP 422: file is not accepted by GitHub" },
          ]),
        );
        await expect(panel.getByRole("button", { name: /Retry failed/ })).toBeVisible();
        await panel.getByRole("button", { name: /Retry failed/ }).click();
        await page.waitForFunction(
          () => (window as any).__gh.calls.filter((c: any[]) => c[0] === "upload").length === 2,
        );
        expect(await page.evaluate(() => (window as any).__gh.names)).toEqual(["second #2 view.png"]);
        await page.evaluate(() =>
          (window as any).__gh.finish([
            { name: "second #2 view.png", state: "uncertain", message: "gh did not finish in time." },
          ]),
        );
        await expect(panel.locator('[data-state="uncertain"]')).toBeVisible();
      });

      for (const platform of ["darwin", "win32"] as const) {
        test(`gh missing on ${platform} shows that platform's install help`, async ({ page }) => {
          const { panel } = await start(page, status("missing", platform));
          await panel.getByRole("button", { name: "New issue" }).click();
          // The card probes as soon as it shows; adding files is off until gh works.
          await expect(panel.locator(".gh-attach__help")).toBeVisible();
          await expect(panel.getByRole("button", { name: "Add files" })).toBeDisabled();
        });
      }

      test("wrong account and too old", async ({ page }) => {
        const { panel } = await start(page, status("wrong-account", "darwin"));
        await panel.getByRole("button", { name: "New issue" }).click();
        await expect(panel.locator(".gh-attach__help")).toBeVisible();
        await expect(panel.getByRole("button", { name: "Add files" })).toBeDisabled();
      });

      test("issue detail with thumbnails, lightbox and add attachments", async ({ page }) => {
        // Quick search only previews an issue; adding attachments lives in the Issues tab, so the detail opens there.
        await start(page, status("ok"));
        await page.keyboard.press("Escape");
        // Narrow widths fold the inbox tabs into a menu; wide ones show them.
        await page.locator(".azure-inbox__toolbar").first().waitFor({ state: "attached" });
        const tabsTrigger = page.locator(".azure-inbox__tabs-trigger");
        if (await tabsTrigger.isVisible()) await tabsTrigger.click();
        await page.locator(".azure-inbox__toolbar").getByRole("button", { name: "Issues", exact: true }).click();
        const panel = page.getByRole("region", { name: "GitHub search results" });
        await expect(panel).toBeVisible();
        await panel.getByRole("button", { name: /Login button misaligned on Safari/ }).click();
        await expect(panel.getByRole("heading", { name: "Login button misaligned on Safari" })).toBeVisible();
        await expect(panel.locator(".gh-strip__thumb img")).toHaveCount(1);
        await panel.locator(".gh-strip__thumb").first().click();
        await expect(page.getByTestId("gh-attachment-lightbox")).toBeVisible();
        await page.keyboard.press("Escape");
        await panel.getByText("Comments (1)").click();
        await expect(panel.locator(".gh-strip__thumb img")).toHaveCount(2);
        await panel.getByText("More", { exact: true }).click();
        await panel.getByRole("menuitem", { name: "Add attachments" }).click();
        await panel
          .locator('input[type="file"]')
          .setInputFiles([{ name: "after.png", mimeType: "image/png", buffer: shotB }]);
        await expect(panel.getByRole("button", { name: /Upload 1 file/ })).toBeEnabled();
        await panel.getByText("Comments (1)").scrollIntoViewIfNeeded();
      });
    });
  }
}
