import { test, expect, type Locator, type Page } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

// Use the DOM renderer to check which rows are visible.
test.use({ launchOptions: { args: ["--disable-webgl"] } });

const SESSION_ID = "ws-frontend:panel-shell";
let mock: Awaited<ReturnType<typeof startMockServer>>;

test.beforeAll(async () => {
  const output = Array.from({ length: 150 }, (_, i) => `line-${i}`).join("\r\n");
  mock = await startMockServer({ fixture: "multi-workspace", terminalOutput: { [SESSION_ID]: output } });
});
test.afterAll(async () => {
  await mock?.close();
});

async function openTerminal(page: Page) {
  mock.terminalInputs.length = 0;
  await openApp(page, mock);
  const host = page.locator(`.terminal-host[data-session-id="${SESSION_ID}"]`);
  const rows = host.locator(".xterm-rows");
  const jump = page.getByRole("button", { name: "Jump to bottom" });
  await expect(rows).toContainText("line-149");
  await expect(jump).toHaveCount(0);
  return { host, rows, jump };
}

test("new output leaves scrollback in place until the user jumps to the bottom", async ({ page }) => {
  const { host, rows, jump } = await openTerminal(page);
  await host.click();
  await page.mouse.wheel(0, -510);
  await expect(jump).toBeVisible();
  await expect(rows).not.toContainText("line-149");

  // A cursor position report confirms xterm has parsed the new output.
  mock.sendTerminalData(SESSION_ID, "\r\nBuild finished\x1b[6n");
  await expect.poll(() => mock.terminalInputs.some((input) => input.data.endsWith("R"))).toBe(true);
  await expect(rows).not.toContainText("Build finished");
  await jump.click();
  await expect(rows).toContainText("Build finished");
  await expect(jump).toHaveCount(0);
  await expect(host.locator("textarea")).toBeFocused();
  assertNoErrors(page);
});

test.describe("Mobile terminal", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  async function swipeDown(host: Locator) {
    const page = host.page();
    const box = (await host.boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 4;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + 180 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
  }

  test("after Android Back a swipe leaves the keyboard dismissed and the draft intact", async ({ page }) => {
    await page.addInitScript(() => {
      window.StridetermViewport = { postMessage() {} };
    });
    const { host, jump } = await openTerminal(page);
    const input = page.locator("[data-role='mobile-input-bar-input']");
    const inset = (bottom: number) =>
      page.evaluate((bottom) => {
        window.__stridetermViewport!.update({ width: innerWidth, height: innerHeight, bottom });
      }, bottom);
    await input.tap();
    await inset(320);
    await input.fill("unfinished command");
    await inset(120);
    await expect(input).toBeFocused();
    // Back hides the IME without blurring the textarea. A focused composer
    // makes WebView show the IME again when the terminal consumes a swipe.
    await inset(0);
    await expect(input).not.toBeFocused();
    await swipeDown(host);
    await expect(jump).toBeVisible();
    await expect(input).not.toBeFocused();
    await expect(host.locator("textarea")).not.toBeFocused();
    await input.tap();
    // A repeat of the last inset before the keyboard starts opening is not a dismissal.
    await inset(0);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("unfinished command");
    expect(mock.terminalInputs).toEqual([]);
    assertNoErrors(page);
  });

  test("jumping after a swipe keeps the composer focused and sends no input", async ({ page }) => {
    const { host, rows, jump } = await openTerminal(page);
    const input = page.locator("[data-role='mobile-input-bar-input']");
    await input.tap();
    await expect(input).toBeFocused();
    await swipeDown(host);
    await expect(jump).toBeVisible();
    await expect(rows).not.toContainText("line-149");
    await jump.tap();
    await expect(rows).toContainText("line-149");
    await expect(jump).toHaveCount(0);
    await expect(input).toBeFocused();
    expect(mock.terminalInputs).toEqual([]);
    assertNoErrors(page);
  });
});

test("the tab menu copies only a completed shell result without the prompt", async ({ page }) => {
  const { rows } = await openTerminal(page);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          document.body.dataset.copied = value;
        },
      },
    });
  });
  mock.sendTerminalData(
    SESSION_ID,
    "\r\n$ echo ok\r\n\x1b]133;C\x07\x1b[32mresult-ok\x1b[0m\r\n\x1b]133;D;0\x07\x1b]133;A\x07prompt> ",
  );
  await expect(rows).toContainText("result-ok");
  await page.locator(`button.tab[data-view-id="${SESSION_ID}"]`).click({ button: "right" });
  await page.getByRole("button", { name: /Copy last command output/ }).click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", "result-ok");
  assertNoErrors(page);
});
