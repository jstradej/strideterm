import { readFileSync } from "node:fs";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

async function readImagePixels(screen: Locator) {
  // The screenshot includes the final composition of all terminal layers.
  const screenshot = await screen.screenshot({ scale: "css" });
  return screen.evaluate(async (_, png) => {
    const bytes = Uint8Array.from(atob(png), (byte) => byte.charCodeAt(0));
    const blob = new Blob([bytes], { type: "image/png" });
    const bitmap = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    const { width, height } = canvas;
    const pixels = context.getImageData(0, 0, width, height).data;
    const bounds = (matches: (red: number, green: number, blue: number) => boolean) => {
      let left = width;
      let top = height;
      let right = -1;
      let bottom = -1;
      let count = 0;
      for (let offset = 0; offset < pixels.length; offset += 4) {
        if (!matches(pixels[offset], pixels[offset + 1], pixels[offset + 2])) continue;
        const x = (offset / 4) % width;
        const y = Math.floor(offset / 4 / width);
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x);
        bottom = Math.max(bottom, y);
        count++;
      }
      return count ? { left, top, right, bottom, count } : null;
    };
    return {
      red: bounds((r, g, b) => r > 240 && g < 10 && b < 10),
      green: bounds((r, g, b) => r < 10 && g > 240 && b < 10),
    };
  }, screenshot.toString("base64"));
}

function galleryReplay() {
  const png = readFileSync("assets/appx/StoreLogo.png", "base64");
  return (
    "\x1b[?1049h\x1b[5;4H\x1b_Ga=T,t=d,f=100,c=8,r=4,C=1,i=7,m=1;" +
    png.slice(0, 4096) +
    "\x1b\\\x1b_Gm=0,q=2;" +
    png.slice(4096) +
    "\x1b\\" +
    '\x1b[2;4H\x1bP9;1;0q"1;1;24;12#224;2;100;0;0#224!24~-!24~\x1b\\'
  );
}

async function openGallery(page: Page, sessionId: string, mobile: boolean) {
  const screen = page.locator(`.terminal-host[data-session-id="${sessionId}"] .xterm-screen`);
  const image = screen.locator(".terminal-kitty-images img");
  // The Sixel decoder can finish after the PNG, especially in WebKit.
  await expect.poll(async () => (await readImagePixels(screen)).red?.count).toBeGreaterThan(200);
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(50);
  const box = (await image.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  if (mobile) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
  return page.getByRole("dialog", { name: "Terminal image" });
}

for (const mobile of [false, true]) {
  test.describe(mobile ? "Mobile" : "Desktop", () => {
    if (mobile)
      test.use({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      });
    test("decodes a chunked Kitty PNG, moves it and releases its pixels", async ({ page }) => {
      const sessionId = "ws-frontend:panel-shell";
      const png = readFileSync("assets/icon.png", "base64");
      const mock = await startMockServer({ fixture: "multi-workspace" });
      try {
        await openApp(page, mock);
        const host = page.locator(`.terminal-host[data-session-id="${sessionId}"]`);
        await expect(host.locator(".xterm-screen")).toBeVisible();
        const send = (data: string) => mock.sendTerminalData(sessionId, data);
        const command = (args: string, part = "") => "\x1b_G" + args + ";" + part + "\x1b\\";
        const image = host.locator(".terminal-kitty-images img");
        send("\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[2;3H\x1b");
        const chunks = png.match(/.{1,4096}/g)!;
        for (const [index, part] of chunks.entries()) {
          const prefix = index === 0 ? "a=T,t=d,f=100,c=16,r=8,C=1,i=49408," : "";
          const frame = command(prefix + "q=2,m=" + Number(index < chunks.length - 1), part);
          send(frame.slice(index === 0 ? 1 : 0));
        }
        await expect(image).toBeVisible();
        await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(160);
        // A font load or a viewport change can resize cells between placements.
        // Check each one against the grid reported to the PTY at that point.
        const expectPlacement = (x: number, y: number, width: number, height: number) =>
          expect
            .poll(async () => {
              const size = mock.terminalSizes.get(sessionId);
              if (!size) return null;
              return image.evaluate((img, { cols, rows }) => {
                const screen = img.closest(".xterm-screen")!.getBoundingClientRect();
                const box = img.getBoundingClientRect();
                const cellWidth = screen.width / cols;
                const cellHeight = screen.height / rows;
                return [
                  (box.x - screen.x) / cellWidth,
                  (box.y - screen.y) / cellHeight,
                  box.width / cellWidth,
                  box.height / cellHeight,
                ];
              }, size);
            })
            .toEqual([x, y, width, height].map((value) => expect.closeTo(value, 1)));
        await expectPlacement(2, 1, 16, 8);
        const dialog = page.getByRole("dialog", { name: "Terminal image" });
        const canvas = dialog.locator("canvas");
        const box = (await image.boundingBox())!;
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        mock.terminalInputs.length = 0;
        if (mobile) await page.touchscreen.tap(x, y);
        else {
          await page.mouse.move(x, y);
          await expect(host.locator(".xterm-screen")).toHaveCSS("cursor", "zoom-in");
          await page.mouse.click(x, y);
        }
        await expect(dialog).toBeVisible();
        await expect(canvas).toHaveAttribute("width", "1024");
        const fitted = (await canvas.boundingBox())!;
        expect(fitted.width).toBeGreaterThan(box.width);
        if (mobile) {
          const cdp = await page.context().newCDPSession(page);
          const points = (distance: number) => [195 - distance, 195 + distance].map((x, id) => ({ x, y: 430, id }));
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points(40) });
          await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: points(85) });
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          await cdp.detach();
        } else {
          await page.mouse.move(640, 350);
          await page.mouse.wheel(0, -180);
        }
        await expect.poll(async () => (await canvas.boundingBox())!.width).toBeGreaterThan(fitted.width);
        await dialog.getByRole("button", { name: "1:1" }).click();
        await expect(dialog.locator("output")).toHaveText("100%");
        await expect.poll(async () => (await canvas.boundingBox())!.width).toBeCloseTo(1024);
        if (!mobile) {
          await page.keyboard.press("+");
          await expect(dialog.locator("output")).toHaveText("125%");
          const top = (await canvas.boundingBox())!.y;
          await page.mouse.move(600, 300);
          await page.mouse.down();
          await page.mouse.move(600, 380);
          await page.mouse.up();
          await expect.poll(async () => (await canvas.boundingBox())!.y).toBeCloseTo(top + 80);
          await page.keyboard.press("0");
          await expect.poll(async () => (await canvas.boundingBox())!.width).toBeCloseTo(fitted.width);
          await page.keyboard.press("Escape");
        } else await dialog.getByRole("button", { name: "Close image" }).tap();
        await expect(dialog).toHaveCount(0);
        await expectPlacement(2, 1, 16, 8);
        // Opening and zooming must not also click, scroll or type into a mouse-tracking TUI.
        expect(mock.terminalInputs.filter((input) => input.sessionId === sessionId)).toEqual([]);
        const nextToImage = box.x + box.width + 12;
        if (mobile) await page.touchscreen.tap(nextToImage, y);
        else await page.mouse.click(nextToImage, y);
        await expect.poll(() => mock.terminalInputs.some((input) => input.data.includes("\x1b[<0;"))).toBe(true);
        await expect(dialog).toHaveCount(0);
        send("\x1b[5;5H" + command("a=d,d=i,i=49408,q=2") + command("a=p,i=49408,c=8,r=4,C=1,q=2"));
        await expectPlacement(4, 4, 8, 4);
        send(command("a=d,d=I,i=49408,q=2") + command("a=p,i=49408,c=8,r=4,C=1,q=2"));
        await expect(image).toHaveCount(0);
        // A cancelled upload must not complete after a delete. A file transport
        // is never a request to read a local file, even if its payload is PNG.
        const small = readFileSync("assets/appx/StoreLogo.png", "base64");
        send(command("a=T,t=d,f=100,c=2,r=2,C=1,i=1,m=1", small.slice(0, 4096)));
        send(command("a=d,d=I,i=1,q=2") + command("m=0,q=2", small.slice(4096)));
        send(
          command("a=T,t=f,f=100,c=2,r=2,C=1,i=2,m=1", small.slice(0, 4096)) + command("m=0,q=2", small.slice(4096)),
        );
        // A valid upload acts as an ordered barrier for the preceding frames.
        send(
          command("a=T,t=d,f=100,c=2,r=2,C=1,i=3,m=1", small.slice(0, 4096)) + command("m=0,q=2", small.slice(4096)),
        );
        await expect(image).toHaveCount(1);
        await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
        send("\x1b[2J");
        await expect(image).toHaveCount(0);
        assertNoErrors(page);
      } finally {
        await page.close();
        await mock.close();
      }
    });
    test("browses Kitty and Sixel in buffer order after the terminal clears", async ({ page }) => {
      const sessionId = "ws-frontend:panel-shell";
      const data = galleryReplay();
      const mock = await startMockServer({ fixture: "multi-workspace", terminalReplay: { [sessionId]: data } });
      try {
        await openApp(page, mock);
        mock.terminalInputs.length = 0;
        const dialog = await openGallery(page, sessionId, mobile);
        const canvas = dialog.locator("canvas");
        const prev = dialog.getByRole("button", { name: "Previous image" });
        const next = dialog.getByRole("button", { name: "Next image" });
        await expect(dialog.getByText("2 / 2")).toBeVisible();
        await expect(next).toBeDisabled();
        await expect(canvas).toHaveAttribute("width", "50");
        await dialog.getByRole("button", { name: "1:1" }).click();
        mock.sendTerminalData(sessionId, "\x1bc");
        await expect(
          page.locator(`.terminal-host[data-session-id="${sessionId}"] .terminal-kitty-images img`),
        ).toHaveCount(0);
        if (mobile) await prev.tap();
        else await page.keyboard.press("ArrowLeft");
        await expect(dialog.getByText("1 / 2")).toBeVisible();
        await expect(prev).toBeDisabled();
        await expect(canvas).toHaveAttribute("width", "24");
        await expect(dialog.getByRole("button", { name: "Fit" })).toHaveAttribute("aria-pressed", "true");
        await expect.poll(async () => (await readImagePixels(canvas)).red?.count).toBeGreaterThan(24 * 12);
        if (mobile) await next.tap();
        else await page.keyboard.press("ArrowRight");
        await expect(canvas).toHaveAttribute("width", "50");
        await expect(dialog.getByText("2 / 2")).toBeVisible();
        if (!mobile) {
          await prev.click();
          await expect(canvas).toHaveAttribute("width", "24");
          await page.keyboard.press("ArrowRight");
          await expect(canvas).toHaveAttribute("width", "50");
        }
        expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await dialog.getByRole("button", { name: "Close image" }).click();
        expect(mock.terminalInputs.filter((input) => input.sessionId === sessionId)).toEqual([]);
        assertNoErrors(page);
      } finally {
        await page.close();
        await mock.close();
      }
    });
    test("copies and downloads original PNG pixels independently of zoom", async ({ page }) => {
      const sessionId = "ws-frontend:panel-shell";
      const mock = await startMockServer({
        fixture: "multi-workspace",
        terminalReplay: { [sessionId]: galleryReplay() },
      });
      try {
        await openApp(page, mock);
        // Capture the real ClipboardItem without changing the machine's clipboard.
        await page.evaluate(() => {
          Object.defineProperty(navigator.clipboard, "write", {
            value: async ([item]: ClipboardItem[]) => {
              const blob = await item.getType("image/png");
              const bitmap = await createImageBitmap(blob);
              document.body.dataset.copiedPng = [blob.type, bitmap.width, bitmap.height].join(",");
              bitmap.close();
            },
          });
        });
        const dialog = await openGallery(page, sessionId, mobile);
        await dialog.getByRole("button", { name: "Zoom in" }).click();
        const copy = dialog.getByRole("button", { name: "Copy image" });
        await expect(copy).toBeVisible();
        if (mobile) await copy.tap();
        else await page.keyboard.press("Control+c");
        await expect(dialog.getByText("Image copied")).toBeVisible();
        await expect(page.locator("body")).toHaveAttribute("data-copied-png", "image/png,50,50");
        const previous = dialog.getByRole("button", { name: "Previous image" });
        if (mobile) await previous.tap();
        else await previous.click();
        await expect(dialog.getByText("Image copied")).toHaveCount(0);
        const download = page.waitForEvent("download", { timeout: 5000 });
        if (mobile) await dialog.getByRole("button", { name: "Save PNG" }).tap();
        else await page.keyboard.press("Meta+s");
        const saved = await download;
        expect(saved.suggestedFilename()).toBe("terminal-image-1.png");
        const file = readFileSync(await saved.path());
        expect([file.readUInt32BE(16), file.readUInt32BE(20)]).toEqual([24, 12]);
        assertNoErrors(page);
      } finally {
        await page.close();
        await mock.close();
      }
    });
    test("renders Sixel pixels in the terminal during replay", async ({ page }) => {
      const sessionId = "ws-frontend:panel-shell";
      // Codex-style transparent Sixel, solid red rectangle at the cursor.
      // A green cell directly above the image gives an independent position reference.
      const data =
        '\x1b[?1049h\x1b[2;4H\x1b[48;2;0;255;0m \x1b[0m\x1b[3;4H\x1bP9;1;0q"1;1;24;12#224;2;100;0;0#224!24~-!24~\x1b\\';
      const mock = await startMockServer({ fixture: "multi-workspace", terminalReplay: { [sessionId]: data } });
      try {
        await openApp(page, mock);
        const screen = page.locator(`.terminal-host[data-session-id="${sessionId}"] .xterm-screen`);
        await expect(screen).toBeVisible();
        await expect(async () => {
          const { red, green } = await readImagePixels(screen);
          expect(green).not.toBeNull();
          expect(red).not.toBeNull();
          expect(Math.abs(red!.left - green!.left)).toBeLessThanOrEqual(1);
          expect(Math.abs(red!.top - (green!.bottom + 1))).toBeLessThanOrEqual(1);
          // Allow a pixel of antialiasing at each edge of the 24 × 12 rectangle.
          expect(Math.abs(red!.right - red!.left + 1 - 24)).toBeLessThanOrEqual(2);
          expect(Math.abs(red!.bottom - red!.top + 1 - 12)).toBeLessThanOrEqual(2);
          expect(red!.count).toBeGreaterThanOrEqual(22 * 10);
        }).toPass({ timeout: 10_000 });
        const { red } = await readImagePixels(screen);
        const box = (await screen.boundingBox())!;
        const x = box.x + red!.left + 10;
        const y = box.y + red!.top + 5;
        if (mobile) await page.touchscreen.tap(x, y);
        else await page.mouse.click(x, y);
        const dialog = page.getByRole("dialog", { name: "Terminal image" });
        await expect(dialog).toBeVisible();
        await expect(dialog.locator("canvas")).toHaveAttribute("width", "24");
        mock.sendTerminalData(sessionId, "\x1bc");
        await expect
          .poll(async () => (await readImagePixels(dialog.locator("canvas"))).red?.count)
          .toBeGreaterThan(24 * 12);
        await dialog.getByRole("button", { name: "Close image" }).click();
        await expect(dialog).toHaveCount(0);
        await expect.poll(async () => (await readImagePixels(screen)).red).toBeNull();
        assertNoErrors(page);
      } finally {
        await page.close();
        await mock.close();
      }
    });
  });
}

test.describe("Embedded phone", () => {
  test.use({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });
  test("offers system sharing when downloads and image clipboard are unavailable", async ({ page }) => {
    const sessionId = "ws-frontend:panel-shell";
    const mock = await startMockServer({
      fixture: "multi-workspace",
      terminalReplay: { [sessionId]: galleryReplay() },
    });
    try {
      await openApp(page, mock);
      await page.evaluate(() => {
        Object.defineProperty(window, "StridetermHost", { value: { postMessage() {} } });
        Object.defineProperties(navigator, {
          clipboard: { value: { write: async () => {} } },
          canShare: { value: (data: ShareData) => data.files?.[0]?.type === "image/png" },
          share: {
            value: async ({ files }: ShareData) => {
              const file = files![0];
              const bitmap = await createImageBitmap(file);
              document.body.dataset.sharedPng = [file.name, bitmap.width, bitmap.height].join(",");
              bitmap.close();
            },
          },
        });
      });
      const dialog = await openGallery(page, sessionId, true);
      await expect(dialog.getByRole("button", { name: "Copy image" })).toHaveCount(0);
      await expect(dialog.getByRole("button", { name: "Save PNG" })).toHaveCount(0);
      const share = dialog.getByRole("button", { name: "Share PNG" });
      await expect(share).toBeVisible();
      await dialog.getByRole("button", { name: "Previous image" }).tap();
      await share.tap();
      await expect(page.locator("body")).toHaveAttribute("data-shared-png", "terminal-image-1.png,24,12");
      expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      assertNoErrors(page);
    } finally {
      await page.close();
      await mock.close();
    }
  });
});
