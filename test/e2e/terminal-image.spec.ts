import { readFileSync } from "node:fs";
import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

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
        send("\x1b[?1049h\x1b[2;3H\x1b");
        const chunks = png.match(/.{1,4096}/g)!;
        for (const [index, part] of chunks.entries()) {
          const prefix = index === 0 ? "a=T,t=d,f=100,c=16,r=8,C=1,i=49408," : "";
          const frame = command(prefix + "q=2,m=" + Number(index < chunks.length - 1), part);
          send(frame.slice(index === 0 ? 1 : 0));
        }
        await expect(image).toBeVisible();
        await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(160);
        const original = (await image.boundingBox())!;
        send("\x1b[5;5H" + command("a=d,d=i,i=49408,q=2") + command("a=p,i=49408,c=8,r=4,C=1,q=2"));
        await expect.poll(async () => (await image.boundingBox())?.y).toBeGreaterThan(original.y);
        expect((await image.boundingBox())!.width).toBeCloseTo(original.width / 2, 1);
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
    test("renders Sixel pixels in the terminal during replay", async ({ page }) => {
      const sessionId = "ws-frontend:panel-shell";
      // Codex-style transparent Sixel, solid red rectangle at the cursor.
      const data = '\x1b[?1049h\x1b[3;4H\x1bP9;1;0q"1;1;24;12#224;2;100;0;0#224!24~-!24~\x1b\\';
      const mock = await startMockServer({ fixture: "multi-workspace", terminalOutput: { [sessionId]: data } });
      try {
        await openApp(page, mock);
        const layer = page.locator(`.terminal-host[data-session-id="${sessionId}"] .xterm-image-layer`);
        await expect(layer).toBeVisible();
        await expect
          .poll(() =>
            layer.evaluate((canvas: HTMLCanvasElement) => {
              const pixels = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
              for (let i = 0; i < pixels.length; i += 4)
                if (pixels[i] > 240 && pixels[i + 1] < 10 && pixels[i + 3] === 255) return true;
              return false;
            }),
          )
          .toBe(true);
        assertNoErrors(page);
      } finally {
        await page.close();
        await mock.close();
      }
    });
  });
}
