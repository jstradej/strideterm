import { test, expect, type Page } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

const shell = "ws-frontend:panel-shell";
const agent = "ws-frontend:panel-claude";
const cwd = "/home/user/projects/frontend";
const start = "\x1b]133;C\x07";
const end = "\x1b]133;D;0\x07";
const host = (page: Page, id = shell) => page.locator(`.terminal-host[data-session-id="${id}"]`);
const tab = (page: Page, id = shell) => page.locator(`button.tab[data-view-id="${id}"]`);

test.use({ launchOptions: { args: ["--disable-webgl"] } });

type OpenRequest = { path: string; workspaceCwd?: string; line?: number; column?: number; forceSystem?: boolean };

// xterm registers link providers only during construction. Supply the desktop
// capability at the transport boundary before mount, keeping the mock server's
// HTTP/WS connection and the real terminal controller, parser and clipboard UI.
async function enableLocalActions(page: Page, openPath: (request: OpenRequest) => unknown) {
  await page.exposeFunction("openTestPath", openPath);
  await page.route(
    (url) => url.pathname === "/transport.ts" && !url.searchParams.has("original-transport"),
    async (route) => {
      const real = JSON.stringify(route.request().url().split("?")[0] + "?original-transport");
      await route.fulfill({
        contentType: "application/javascript",
        body: `
      export * from ${real};
      import {createTransport as createOriginal} from ${real};
      export function createTransport(...args){
        return Object.assign(createOriginal(...args),{isRemote:false,openTerminalPath:window.openTestPath});
      }
    `,
      });
    },
  );
}

async function startSession(
  page: Page,
  options: { local?: boolean; files?: boolean; openPath?: (request: OpenRequest) => unknown } = {},
) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          document.body.dataset.copied = value;
        },
      },
    });
  });
  if (options.local) await enableLocalActions(page, options.openPath ?? (() => ({ ok: false })));
  const mock = await startMockServer({
    fixture: "multi-workspace",
    patchState(payload) {
      const ws = payload.appState.workspaces[0];
      if (options.files)
        ws.panels.push({ id: "files", title: "Files", command: "__files__", shell: false, startup: "none" });
      payload.workspace.workspace = ws;
    },
    terminalOutput: { [shell]: "Shell ready\r\n", [agent]: "Agent ready\r\n" },
  });
  try {
    await openApp(page, mock);
    await expect(host(page).locator(".xterm-rows")).toContainText("Shell ready");
    return mock;
  } catch (error) {
    await mock.close();
    throw error;
  }
}

// xterm hit-tests cells, so measure after the terminal font replaces the
// fallback and xterm has resized the rows (as in terminal-tap.spec.ts).
async function terminalRow(page: Page, text: string) {
  const row = host(page).locator(".xterm-rows > div").filter({ hasText: text });
  await expect(row).toBeVisible();
  await row.evaluate(async () => {
    await document.fonts.ready;
  });
  await (await row.elementHandle()).waitForElementState("stable");
  return row;
}

async function clickReference(page: Page, link: string) {
  const row = await terminalRow(page, link);
  const box = (await row.boundingBox())!;
  await page.mouse.move(box.x + 22, box.y + box.height / 2);
  await expect(host(page).locator(".xterm-screen")).toHaveClass(/xterm-cursor-pointer/);
  await page.mouse.click(box.x + 22, box.y + box.height / 2);
}

test("a terminal range opens the matching lines in Files and copies the same reference", async ({ page }) => {
  const calls: OpenRequest[] = [];
  const mock = await startSession(page, {
    local: true,
    files: true,
    openPath: (request) => {
      calls.push(request);
      return { ok: true, internal: true, absPath: cwd + "/src/index.ts" };
    },
  });
  try {
    const content = Array.from({ length: 125 }, (_, i) => "// source row " + (i + 1)).join("\n");
    await page.route("**/api/file/list", (route) => {
      const path = route.request().postDataJSON().relativePath;
      const entries =
        path === "src"
          ? [{ name: "index.ts", relativePath: "src/index.ts", kind: "file", size: content.length }]
          : [{ name: "src", relativePath: "src", kind: "directory" }];
      return route.fulfill({ json: { entries, path } });
    });
    for (const action of ["read", "preview"])
      await page.route("**/api/file/" + action, (route) =>
        route.fulfill({ json: { kind: "text", content, mimeType: "text/plain" } }),
      );
    await page.route("**/api/file/git-status", (route) =>
      route.fulfill({ json: { isRepo: false, entries: {}, directories: {} } }),
    );
    const ref = "src/index.ts#L82-L86";
    mock.sendTerminalData(shell, ref + "\r\n");
    await clickReference(page, ref);
    await expect.poll(() => calls).toEqual([{ path: "src/index.ts", line: 82, workspaceCwd: cwd }]);
    const editor = page.locator(".file-editor");
    await expect(editor.locator(".view-lines")).toContainText("source row 82");
    await expect(editor.locator(".selected-text").first()).toBeVisible();
    await page.keyboard.press("F1");
    await page.keyboard.type("Copy relative path with line numbers");
    await page.keyboard.press("Enter");
    await expect(page.locator("body")).toHaveAttribute("data-copied", ref);
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("a missing file reports an error without switching away from the shell", async ({ page }) => {
  const calls: OpenRequest[] = [];
  const mock = await startSession(page, {
    local: true,
    files: true,
    openPath: (request) => {
      calls.push(request);
      return { ok: false, error: "File not found", absPath: cwd + "/old.ts" };
    },
  });
  try {
    mock.sendTerminalData(shell, "old.ts:42:5\r\n");
    await clickReference(page, "old.ts:42:5");
    await expect(page.getByText(/File not found/).first()).toBeVisible();
    expect(calls).toEqual([{ path: "old.ts", line: 42, column: 5, workspaceCwd: cwd }]);
    await expect(host(page)).toBeVisible();
    await expect(page.locator(".file-editor")).toHaveCount(0);
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

type Mock = Awaited<ReturnType<typeof startMockServer>>;

async function finishCommand(page: Page, mock: Mock, output: string) {
  mock.sendTerminalData(shell, "$ check\r\n" + start + output + "\r\n" + end + "\x1b]133;A\x07prompt> ");
  await expect(host(page).locator(".xterm-rows")).toContainText(output);
}

async function reviewOutput(page: Page, mock: Mock, bracketedPaste: boolean) {
  await tab(page, agent).click();
  await expect(host(page, agent).locator(".xterm-rows")).toContainText("Agent ready");
  mock.sendTerminalData(agent, (bracketedPaste ? "\x1b[?2004h" : "\x1b[?2004l") + "Waiting for input\r\n");
  await expect(host(page, agent).locator(".xterm-rows")).toContainText("Waiting for input");
  await tab(page).click();
  await finishCommand(page, mock, "private output");
  await tab(page).click({ button: "right" });
  await page.getByRole("button", { name: /Review output for agent/ }).click();
  const draft = page.getByLabel("Prompt and command output");
  await expect(draft).toHaveValue(/\n\nprivate output$/);
  return draft;
}

const agentInput = (mock: Mock) =>
  mock.terminalInputs
    .filter((input) => input.sessionId === agent)
    .map((input) => input.data)
    .join("");
const pasteButton = (page: Page) => page.getByRole("button", { name: "Paste into agent" });

test("review pastes only the edited draft into the agent without submitting it", async ({ page }) => {
  const mock = await startSession(page, { local: true });
  try {
    const draft = await reviewOutput(page, mock, true);
    await draft.fill("explain failed check");
    await pasteButton(page).click();
    await expect(host(page, agent)).toBeVisible();
    await expect.poll(() => agentInput(mock)).toBe("\x1b[200~explain failed check\x1b[201~");
    expect(mock.terminalSubmits).toEqual([]);
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("an updated shell result invalidates the preview before paste", async ({ page }) => {
  const mock = await startSession(page, { local: true });
  try {
    await reviewOutput(page, mock, true);
    await finishCommand(page, mock, "replacement output");
    await pasteButton(page).click();
    await expect(page.locator(".command-output [role=alert]")).toContainText("The command output changed");
    expect(agentInput(mock)).toBe("");
    expect(mock.terminalSubmits).toEqual([]);
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("an agent without bracketed paste cannot receive command output", async ({ page }) => {
  const mock = await startSession(page, { local: true });
  try {
    await reviewOutput(page, mock, false);
    await pasteButton(page).click();
    await expect(page.locator(".command-output [role=alert]")).toContainText("not ready for a safe paste");
    expect(agentInput(mock)).toBe("");
    expect(mock.terminalSubmits).toEqual([]);
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("remote sessions offer copying only after completion and never offer agent handoff", async ({ page }) => {
  const mock = await startSession(page);
  try {
    mock.sendTerminalData(shell, start + "in progress\r\n");
    const rows = host(page).locator(".xterm-rows");
    await expect(rows).toContainText("in progress");
    const copy = page.getByRole("button", { name: /Copy last command output/ });
    await tab(page).click({ button: "right" });
    await expect(copy).toBeDisabled();
    await host(page).click();
    mock.sendTerminalData(shell, end + "prompt> ");
    await expect(rows).toContainText("prompt>");
    await tab(page).click({ button: "right" });
    await expect(copy).toBeEnabled();
    await expect(page.getByRole("button", { name: /Review output for agent/ })).toHaveCount(0);
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("terminal search recovers from an invalid regex and navigates both matches", async ({ page }) => {
  const mock = await startSession(page, { local: true });
  try {
    mock.sendTerminalData(shell, "ticket-100\r\nticket-other\r\nticket-200\r\n");
    await expect(host(page).locator(".xterm-rows")).toContainText("ticket-200");
    await tab(page).click({ button: "right" });
    await page.getByRole("button", { name: /Find in terminal/ }).click();
    const input = page.locator(".term-search__input");
    const count = page.locator(".term-search__count");
    await page.getByTitle("Treat the search text as a regular expression").click();
    await input.fill("[");
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(count).toHaveText("Invalid regex");
    await expect(page.getByTitle("Next match (Enter)")).toBeDisabled();
    await input.fill("ticket-\\d+");
    await expect(count).toHaveText("2 of 2");
    await input.press("Enter");
    await expect(count).toHaveText("1 of 2");
    await input.press("Escape");
    await expect(host(page).locator("textarea")).toBeFocused();
    await tab(page).click({ button: "right" });
    await page.getByRole("button", { name: /Find in terminal/ }).click();
    await expect(input).toHaveValue("ticket-\\d+");
    await expect(page.getByTitle("Treat the search text as a regular expression")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("terminal search prefills a selected word but ignores an oversized selection", async ({ page }) => {
  const mock = await startSession(page, { local: true });
  try {
    const longWord = "x".repeat(81);
    mock.sendTerminalData(shell, "needle\r\n" + longWord + "\r\n");
    const input = page.locator(".term-search__input");
    for (const word of ["needle", longWord]) {
      const row = await terminalRow(page, word);
      const bounds = await row.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const { left, right, top, height } = range.getBoundingClientRect();
        return { left, right, top, height };
      });
      const y = bounds.top + bounds.height / 2;
      await page.mouse.move(bounds.left + 1, y);
      await page.mouse.down();
      await page.mouse.move(bounds.right - 1, y, { steps: 10 });
      await page.mouse.up();
      await expect(page.locator("body")).toHaveAttribute("data-copied", word);
      await tab(page).click({ button: "right" });
      await page.getByRole("button", { name: /Find in terminal/ }).click();
      await expect(input).toHaveValue("needle");
      await input.press("Escape");
      await expect(input).toBeHidden();
    }
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});
