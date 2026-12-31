import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

// Remote clients attach xterm's WebGL renderer too, which draws text onto a
// canvas. These assertions read the terminal text from the DOM renderer's
// `.xterm-rows`, so force the DOM fallback (the path WebglAddon's capability
// probe takes on a device without WebGL).
test.use({ launchOptions: { args: ["--disable-webgl"] } });

test.describe("Terminal workspace switching", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;

  test.beforeEach(async () => {
    mock = await startMockServer({
      fixture: "multi-workspace",
      terminalOutput: {
        "ws-frontend:panel-shell": "\r\nfrontend-shell-ready\r\n$ ",
        "ws-backend:panel-shell-2": "\r\nbackend-shell-ready\r\n$ ",
      },
    });
  });

  test.afterEach(async ({ page }) => {
    await page.close();
    await mock?.close();
  });

  function mouseReports(sessionId: string, button: number) {
    return mock.terminalInputs
      .filter((input) => input.sessionId === sessionId && input.data.startsWith("\x1b[<" + button + ";"))
      .map((input) => input.data);
  }

  test("switching away and back preserves terminal scrollback without waiting for a PTY redraw", async ({ page }) => {
    await openApp(page, mock);

    const frontendRows = page.locator('.terminal-host[data-session-id="ws-frontend:panel-shell"] .xterm-rows');
    await expect(frontendRows).toContainText("frontend-shell-ready");

    for (let i = 0; i < 5; i += 1) {
      await page.getByText("Backend API").click();
      await expect(
        page.locator('.terminal-host[data-session-id="ws-backend:panel-shell-2"] .xterm-rows'),
      ).toContainText("backend-shell-ready");

      await page.getByText("Frontend App").click();
      await expect(frontendRows).toContainText("frontend-shell-ready");
    }

    assertNoErrors(page);
  });

  test("a background agent still receives the wheel after its queue fills", async ({ page }) => {
    const sessionId = "ws-backend:panel-shell-2";
    await openApp(page, mock);
    await expect(page.locator(".terminal-host .xterm-rows")).toContainText("frontend-shell-ready");
    // Codex sets these modes just once. Later frames redraw in place and the
    // transcript lives in the process, so scrolling xterm cannot reveal it.
    mock.sendTerminalData(sessionId, "\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h");
    mock.sendTerminalData(sessionId, "\x1b[Hworking".repeat(21_000));
    mock.sendTerminalData(sessionId, "\x1b[2J\x1b[Htranscript-ready");
    mock.sendTerminalData("ws-frontend:panel-shell", " delivered");
    await expect(page.locator(".terminal-host .xterm-rows")).toContainText("delivered");
    await page.getByText("Backend API").click();
    const host = page.locator(`.terminal-host[data-session-id="${sessionId}"]`);
    await expect(host.locator(".xterm-rows")).toContainText("transcript-ready");
    // A large wheel delta should reach the agent as several ticks at the
    // pointer position, all in one write even over a remote connection.
    await host.hover({ position: { x: 80, y: 80 } });
    await expect.poll(() => mouseReports(sessionId, 35).length).toBeGreaterThan(0);
    const position = mouseReports(sessionId, 35).at(-1)!.slice("\x1b[<35;".length);
    await page.mouse.wheel(0, -120);
    await expect.poll(() => mouseReports(sessionId, 64)).toEqual([("\x1b[<64;" + position).repeat(6)]);
    await page.mouse.wheel(0, 20);
    await expect.poll(() => mouseReports(sessionId, 65)).toEqual(["\x1b[<65;" + position]);
    await expect(page.getByRole("button", { name: "Jump to bottom" })).toHaveCount(0);
    assertNoErrors(page);
  });

  test("the app scroll control sends wheel ticks in both directions and stops on release", async ({ page }) => {
    const sessionId = "ws-frontend:panel-shell";
    await openApp(page, mock);
    const host = page.locator(`.terminal-host[data-session-id="${sessionId}"]`);
    const slider = page.getByRole("slider", { name: "Scroll full-screen app" });
    await expect(host.locator(".xterm-rows")).toContainText("frontend-shell-ready");
    await expect(slider).toHaveCount(0);
    mock.sendTerminalData(sessionId, "\x1b[?1049h\x1b[Happ-ready");
    await expect(host.locator(".xterm-rows")).toContainText("app-ready");
    await expect(slider).toHaveCount(0);
    mock.sendTerminalData(sessionId, "\x1b[?1003h\x1b[?1006h");
    await expect(slider).toBeVisible();
    const box = (await slider.boundingBox())!;
    const x = box.x + box.width / 2;
    const ticks = (button: number) => mouseReports(sessionId, button).map((data) => data.split("M").length - 1);
    mock.terminalInputs.length = 0;
    await host.click();
    await expect(host.locator("textarea")).toBeFocused();
    await page.mouse.move(x, box.y + box.height / 2);
    await page.mouse.wheel(0, -120);
    await expect.poll(() => ticks(64)).toEqual([6]);
    await page.mouse.down();
    await page.mouse.move(x, box.y + 10);
    await expect.poll(() => ticks(64)).toContain(16);
    await page.mouse.move(x, box.y + box.height - 10);
    await expect.poll(() => ticks(65)).toContain(16);
    await page.mouse.up();
    await expect(slider).toHaveValue("0");
    await expect(host.locator("textarea")).toBeFocused();
    mock.sendTerminalData(sessionId, "\x1b[?1003l");
    await expect(slider).toHaveCount(0);
    mock.sendTerminalData(sessionId, "\x1b[?1049l");
    await expect(host.locator(".xterm-rows")).toContainText("frontend-shell-ready");
    assertNoErrors(page);
  });
});
