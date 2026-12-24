import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

// Remote clients attach xterm's WebGL renderer too, which draws text onto a
// canvas. The xterm assertion reads text from the DOM renderer's
// `.xterm-rows`, so force the DOM fallback (the path WebglAddon's capability
// probe takes on a device without WebGL).
test.use({ launchOptions: { args: ["--disable-webgl"] } });

/**
 * Mobile composer input bar (MobileInputBar.vue) — the workaround for the
 * upstream xterm.js Android IME bug (xtermjs/xterm.js#3600). On mobile
 * remote clients a plain <input> row is pinned under the terminal; a
 * composed line goes out as one `terminal:submit` WS frame (the backend
 * writes the text and its Enter as a single queued operation), while the
 * accessory keys use the same `terminal:input` channel as xterm's onData,
 * so predictive keyboards never touch xterm's hidden textarea.
 *
 * The mock server records those frames in `mock.terminalSubmits` and
 * `mock.terminalInputs`, which is what the send assertions read.
 */

const MOBILE_VIEWPORT = { width: 390, height: 844 };
const DESKTOP_VIEWPORT = { width: 1280, height: 720 };

// multi-workspace fixture: active workspace ws-frontend, first tab panel-shell.
const ACTIVE_SESSION_ID = "ws-frontend:panel-shell";

const BAR = "[data-role='mobile-input-bar']";
const INPUT = "[data-role='mobile-input-bar-input']";

test.describe("Mobile composer input bar", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({
      fixture: "multi-workspace",
      terminalOutput: {
        "ws-frontend:panel-shell": "\r\n$ echo shell-ready\r\nshell-ready\r\n",
      },
    });
  });
  test.afterAll(async () => {
    await mock?.close();
  });
  test.beforeEach(async ({ request }) => {
    // The mock persists session activation across page loads.
    const response = await request.post(`${mock.url}/api/session/activate`, {
      data: { workspaceId: "ws-frontend", sessionId: ACTIVE_SESSION_ID },
    });
    await expect(response).toBeOK();
    mock.terminalInputs.length = 0;
    mock.terminalSubmits.length = 0;
  });

  test("is visible on a mobile viewport and hidden on desktop", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await openApp(page, mock);

    await expect(page.locator(BAR)).toBeVisible();
    await expect(page.locator(INPUT)).toBeVisible();

    // Desktop viewport hides the bar via the mobile.css media query while
    // the element stays in the DOM (same pattern as .mobile-keyboard-btn).
    await page.setViewportSize(DESKTOP_VIEWPORT);
    await expect(page.locator(BAR)).toBeHidden();

    assertNoErrors(page);
  });

  test("sends the composed line as one submit operation", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await openApp(page, mock);

    const input = page.locator(INPUT);
    await input.fill("echo from-mobile-composer");
    await page.locator(".mobile-input-bar__send").click();

    // Text and Enter travel together; the backend splits them into two
    // queued writes so agent TUIs' paste detection does not swallow the \r.
    await expect
      .poll(() => mock.terminalSubmits, { timeout: 5_000 })
      .toEqual([{ sessionId: ACTIVE_SESSION_ID, text: "echo from-mobile-composer" }]);
    expect(mock.terminalInputs).toEqual([]);
    // The field clears after sending so the next command starts fresh.
    await expect(input).toHaveValue("");

    assertNoErrors(page);
  });

  test("submits via the Enter key (mobile keyboards' send action)", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await openApp(page, mock);

    const input = page.locator(INPUT);
    await input.fill("ls -la");
    await input.press("Enter");

    await expect
      .poll(() => mock.terminalSubmits, { timeout: 5_000 })
      .toEqual([{ sessionId: ACTIVE_SESSION_ID, text: "ls -la" }]);

    assertNoErrors(page);
  });

  test("does not carry a pending draft to another terminal tab", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await openApp(page, mock);

    const input = page.locator(INPUT);
    await input.fill("do not forward");
    await page.locator(".mobile-tab-picker__trigger").click();
    await page.locator(".mobile-tab-picker__item", { hasText: "Claude Code" }).click();

    await expect(input).toHaveValue("");
    await input.fill("pwd");
    await page.locator(".mobile-input-bar__send").click();

    await expect
      .poll(() => mock.terminalSubmits, { timeout: 5_000 })
      .toContainEqual({ sessionId: "ws-frontend:panel-claude", text: "pwd" });
    expect(mock.terminalSubmits).not.toContainEqual({
      sessionId: "ws-frontend:panel-claude",
      text: "do not forward",
    });

    assertNoErrors(page);
  });

  test("switching tabs restores each draft and submits only to its own session", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await openApp(page, mock);

    const input = page.locator(INPUT);
    const selectTab = async (name: string) => {
      await page.locator(".mobile-tab-picker__trigger").click();
      await page.locator(".mobile-tab-picker__item", { hasText: name }).click();
    };
    await input.fill("git status");
    await selectTab("Claude Code");
    await expect(input).toHaveValue("");
    await input.fill("explain the changes");
    await selectTab("Shell");
    await expect(input).toHaveValue("git status");
    expect(mock.terminalSubmits).toEqual([]);

    await input.press("Enter");
    const shell = { sessionId: ACTIVE_SESSION_ID, text: "git status" };
    await expect.poll(() => mock.terminalSubmits).toEqual([shell]);
    await selectTab("Claude Code");
    await expect(input).toHaveValue("explain the changes");
    await input.press("Enter");
    await expect
      .poll(() => mock.terminalSubmits)
      .toEqual([shell, { sessionId: "ws-frontend:panel-claude", text: "explain the changes" }]);
    await selectTab("Shell");
    await expect(input).toHaveValue("");
    expect(mock.terminalInputs).toEqual([]);
    assertNoErrors(page);
  });

  test("editing a multi-line command requires a fresh confirmation before sending", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await openApp(page, mock);

    const input = page.locator(INPUT);
    const send = page.locator(".mobile-input-bar__send");
    const notice = page.locator("[data-role='mobile-input-bar-multiline-notice']");
    await input.fill("pwd\nls");
    await send.click();
    await expect(notice).toBeVisible();

    const edited = "pwd\nls -la";
    await input.fill(edited);
    await expect(notice).toBeHidden();
    await send.click();
    await expect(notice).toBeVisible();
    await expect(input).toHaveValue(edited);
    expect(mock.terminalSubmits).toEqual([]);

    await send.click();
    await expect.poll(() => mock.terminalSubmits).toEqual([{ sessionId: ACTIVE_SESSION_ID, text: edited }]);
    expect(mock.terminalInputs).toEqual([]);
    await expect(input).toHaveValue("");
    await expect(notice).toBeHidden();
    assertNoErrors(page);
  });

  test("a reload restores the draft but never its send confirmation or a sent command", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await openApp(page, mock);

    const input = page.locator(INPUT);
    const send = page.locator(".mobile-input-bar__send");
    const notice = page.locator("[data-role='mobile-input-bar-multiline-notice']");
    const command = "pwd\necho příliš";
    await input.fill(command);
    await send.click();
    await expect(notice).toBeVisible();

    await page.reload();
    await expect(input).toHaveValue(command);
    await expect(notice).toBeHidden();
    await send.click();
    await expect(notice).toBeVisible();
    expect(mock.terminalSubmits).toEqual([]);

    await send.click();
    const expected = [{ sessionId: ACTIVE_SESSION_ID, text: command }];
    await expect.poll(() => mock.terminalSubmits).toEqual(expected);
    await expect(input).toHaveValue("");
    await page.reload();
    await expect(input).toBeVisible();
    await expect(input).toHaveValue("");
    expect(mock.terminalSubmits).toEqual(expected);
    expect(mock.terminalInputs).toEqual([]);
    assertNoErrors(page);
  });

  test("bracketed paste sends a multi-line draft intact on the first submit", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await openApp(page, mock);

    const rows = page.locator('.terminal-host[data-session-id="ws-frontend:panel-shell"] .xterm-rows');
    await expect(rows).toContainText("shell-ready");
    mock.sendTerminalData(ACTIVE_SESSION_ID, "\x1b[?2004hpaste-enabled\r\n");
    await expect(rows).toContainText("paste-enabled");

    const text = "first line\n  indented line";
    await page.locator(INPUT).fill(text);
    await page.locator(".mobile-input-bar__send").click();
    await expect.poll(() => mock.terminalSubmits).toEqual([{ sessionId: ACTIVE_SESSION_ID, text }]);
    expect(mock.terminalInputs).toEqual([]);
    await expect(page.locator(INPUT)).toHaveValue("");
    assertNoErrors(page);
  });

  test("empty submit sends a bare Enter for confirming TUI prompts", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await openApp(page, mock);

    await page.locator(".mobile-input-bar__send").click();

    // An empty submit is written as a lone "\r" by the backend.
    await expect
      .poll(() => mock.terminalSubmits, { timeout: 5_000 })
      .toContainEqual({ sessionId: ACTIVE_SESSION_ID, text: "" });

    assertNoErrors(page);
  });

  test("accessory keys send raw control sequences", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await openApp(page, mock);

    await page.locator(".mobile-input-bar__key", { hasText: "Esc" }).first().click();
    // ^C moved off the top row into the ⋯ menu — open it and pick Ctrl+C there.
    await page.locator(".mobile-input-bar__key--more").click();
    await page.locator(".mobile-input-bar__menu-item", { hasText: "^C" }).click();
    await page.locator(".mobile-input-bar__key", { hasText: /^↑$/ }).click();

    await expect
      .poll(() => mock.terminalInputs, { timeout: 5_000 })
      .toEqual([
        { sessionId: ACTIVE_SESSION_ID, data: "\x1b" },
        { sessionId: ACTIVE_SESSION_ID, data: "\x03" },
        { sessionId: ACTIVE_SESSION_ID, data: "\x1b[A" },
      ]);

    assertNoErrors(page);
  });

  test("paste button inserts clipboard text into the composer without sending", async ({ page, context }) => {
    // localhost is a secure context, so the async Clipboard API is available
    // once the permission is granted on the browser context.
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.setViewportSize(MOBILE_VIEWPORT);
    await openApp(page, mock);

    await page.evaluate(() => navigator.clipboard.writeText("echo from-clipboard"));
    await page.locator(".mobile-input-bar__key--paste").click();

    await expect(page.locator(INPUT)).toHaveValue("echo from-clipboard");
    // Nothing reaches the terminal until the user hits send.
    expect(mock.terminalInputs).toEqual([]);
    expect(mock.terminalSubmits).toEqual([]);

    assertNoErrors(page);
  });

  test("flushes a pending draft before an accessory key", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await openApp(page, mock);

    await page.locator(INPUT).fill("git che");
    await page.locator(".mobile-input-bar__key", { hasText: /^Tab$/ }).click();

    await expect
      .poll(() => mock.terminalInputs, { timeout: 5_000 })
      .toContainEqual({ sessionId: ACTIVE_SESSION_ID, data: "git che\t" });
    await expect(page.locator(INPUT)).toHaveValue("");

    assertNoErrors(page);
  });

  test("collapses to a slim handle and expands back", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await openApp(page, mock);

    await page.locator(".mobile-input-bar__key--collapse").click();
    await expect(page.locator(INPUT)).toBeHidden();
    await expect(page.locator(".mobile-input-bar__expand")).toBeVisible();

    await page.locator(".mobile-input-bar__expand").click();
    await expect(page.locator(INPUT)).toBeVisible();
    // Expanding is a layout action, not an intent to type: the composer stays
    // unfocused so the on-screen keyboard opens only on a direct tap.
    await expect(page.locator(INPUT)).not.toBeFocused();

    assertNoErrors(page);
  });

  test("keeps the terminal usable: xterm still renders mock output above the bar", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await openApp(page, mock);

    await expect(page.locator(".terminal-host .xterm-rows")).toContainText("shell-ready");

    // The bar must sit below the terminal host, not overlap it.
    const hostBottom = await page.locator(".terminal-host").evaluate((el) => el.getBoundingClientRect().bottom);
    const barTop = await page.locator(BAR).evaluate((el) => el.getBoundingClientRect().top);
    expect(hostBottom).toBeLessThanOrEqual(barTop + 1);

    assertNoErrors(page);
  });
});

// ---------------------------------------------------------------------------
// Visual regression — mobile composer bar @visual
// ---------------------------------------------------------------------------
test.describe("Visual regression — mobile input bar @visual", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({
      fixture: "multi-workspace",
      terminalOutput: {
        "ws-frontend:panel-shell": "\r\n$ echo shell-ready\r\nshell-ready\r\n",
      },
    });
  });
  test.afterAll(async () => {
    await mock?.close();
  });

  test("mobile workspace with composer bar", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await openApp(page, mock);
    await expect(page.locator(INPUT)).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page).toHaveScreenshot("mobile-input-bar.png");
  });

  test("mobile workspace with composer bar collapsed", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await openApp(page, mock);
    await page.locator(".mobile-input-bar__key--collapse").click();
    await expect(page.locator(".mobile-input-bar__expand")).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page).toHaveScreenshot("mobile-input-bar-collapsed.png");
  });
});
