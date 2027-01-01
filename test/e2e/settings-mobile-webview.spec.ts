import { test, expect, type Page } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

test.use({ hasTouch: true, isMobile: true });

async function openMobileSettings(page: Page) {
  const hamburger = page.locator(".mobile-hamburger");
  if (await hamburger.isVisible()) await hamburger.click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
}

async function installMobileHost(page: Page) {
  await page.addInitScript(() => {
    window.StridetermHost = { postMessage() {} };
    window.StridetermViewport = {
      postMessage(message) {
        if (message !== "ready") return;
        const reportSize = () =>
          window.__stridetermViewport?.update({
            width: window.innerWidth,
            height: window.innerHeight,
            bottom: 0,
          });
        reportSize();
        window.addEventListener("resize", reportSize);
      },
    };
  });
}

test.describe("Settings in a remote mobile WebView", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({ fixture: "multi-workspace" });
  });
  test.afterAll(async () => {
    await mock?.close();
  });

  test("portrait and landscape expose only phone and available host settings", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installMobileHost(page);
    await openApp(page, mock);
    await openMobileSettings(page);
    const picker = page.getByRole("button", { name: "Settings section", exact: true });
    await expect(picker).toBeVisible();
    await picker.click();
    const listbox = page.getByRole("listbox", { name: "Settings section" });
    const sections = [
      "Appearance",
      "Terminal",
      "Git",
      "Tab templates",
      "Notifications",
      "Agent hooks",
      "Automations",
      "About",
    ];
    await expect(listbox.getByRole("option")).toHaveText(sections);
    await listbox.getByRole("option", { name: "Automations", exact: true }).click();
    await expect(page.getByRole("button", { name: "Pause automations" })).toBeVisible();
    await expect(page.locator(".settings-main")).toContainText("all profiles");

    await page.setViewportSize({ width: 844, height: 390 });
    await picker.click();
    await expect(listbox.getByRole("option")).toHaveText(sections);
    await listbox.getByRole("option", { name: "About", exact: true }).click();
    const main = page.getByRole("main");
    const title = main.getByRole("heading", { level: 1 });
    await expect(title).toHaveCount(1);
    await expect(title).toHaveText("About");
    await expect(title).toHaveCSS(
      "font-family",
      await main.evaluate((element) => getComputedStyle(element).fontFamily),
    );
    expect(await page.locator(".settings-main").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    assertNoErrors(page);
  });

  test("phone sidebar choices stay local, follow the clock button and reset on a narrow screen", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await installMobileHost(page);
    const writes: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && /\/api\/(settings|profile)\//.test(request.url())) writes.push(request.url());
    });
    await openApp(page, mock);
    await openMobileSettings(page);
    const recent = page.getByRole("checkbox", { name: /Recently worked/i });
    const jira = page.getByRole("checkbox", { name: /Jira inbox/i });
    const back = page.getByRole("button", { name: /back to workspace/i });
    await expect(page.getByRole("checkbox", { name: /Dev servers/i })).toHaveCount(0);
    await expect(recent).not.toBeChecked();
    await recent.check();
    await jira.uncheck();
    expect(await page.locator(".settings-main__inner").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await back.click();

    await openApp(page, mock);
    await page.locator(".mobile-hamburger").click();
    const inbox = page.locator(".workspace-new-tile--jira");
    await expect(inbox).toBeHidden();
    await page.getByRole("button", { name: "Hide the recently worked shortcuts" }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(recent).not.toBeChecked();
    await expect(jira).not.toBeChecked();
    await page.getByRole("button", { name: /Restore defaults/i }).click();
    await expect(jira).toBeChecked();
    await back.click();
    await openApp(page, mock);
    await page.locator(".mobile-hamburger").click();
    await expect(inbox).toBeVisible();
    expect(writes).toEqual([]);
    assertNoErrors(page);
  });

  test("a failed sidebar save keeps the edit available for retry", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installMobileHost(page);
    await openApp(page, mock);
    await openMobileSettings(page);
    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === "strideterm:sidebarPreferences") {
          Storage.prototype.setItem = original;
          throw new Error("Cannot save sidebar preferences");
        }
        original.call(this, key, value);
      };
    });
    const jira = page.getByRole("checkbox", { name: /Jira inbox/i });
    await jira.uncheck();
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(jira).not.toBeChecked();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.locator(".settings-save-status")).toHaveText("Saved");
    await openApp(page, mock);
    await openMobileSettings(page);
    await expect(jira).not.toBeChecked();
    assertNoErrors(page);
  });

  test("keeps phone appearance local, persists remote terminal font, and reopens saved values", async ({ page }) => {
    const writes: Record<string, unknown>[] = [];
    await page.setViewportSize({ width: 390, height: 844 });
    await installMobileHost(page);
    await page.route("**/api/settings/update", async (route) => {
      const body = route.request().postDataJSON() as { settings?: Record<string, unknown> };
      writes.push(body.settings || {});
      if (Object.keys(body.settings || {}).some((key) => key !== "terminalFontSizeRemote")) {
        await route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({ error: "denied" }),
        });
        return;
      }
      await route.continue();
    });
    await openApp(page, mock);
    await openMobileSettings(page);
    const picker = page.getByRole("button", { name: "Settings section", exact: true });
    await page.getByRole("button", { name: "Autumn", exact: true }).click();
    await expect(page.locator(".settings-save-status")).toHaveText("Saved");
    await expect(page.locator("html")).toHaveAttribute("data-palette", "autumn");
    expect(writes).toHaveLength(0);

    await picker.click();
    await page.getByRole("option", { name: "Terminal", exact: true }).click();
    const font = page.getByRole("spinbutton", { name: "Terminal font size" });
    const previous = await font.inputValue();
    const next = previous === "18" ? "19" : "18";
    await font.fill(next);
    await expect(page.locator(".settings-save-status")).toHaveText("Saved");
    expect(writes.at(-1)).toEqual({ terminalFontSizeRemote: Number(next) });

    await page.getByRole("button", { name: /back to workspace/i }).click();
    await openApp(page, mock);
    await expect(page.locator("html")).toHaveAttribute("data-palette", "autumn");
    await openMobileSettings(page);
    await expect(page.getByRole("button", { name: "Autumn", exact: true })).toHaveAttribute("aria-pressed", "true");
    await picker.click();
    await page.getByRole("option", { name: "Terminal", exact: true }).click();
    await expect(font).toHaveValue(next);
    await font.fill(previous);
    await expect(page.locator(".settings-save-status")).toHaveText("Saved");
    expect(writes.at(-1)).toEqual({ terminalFontSizeRemote: Number(previous) });
    await page.getByRole("button", { name: /back to workspace/i }).click();
    assertNoErrors(page);
  });

  test("shows a failed font save and retries the allowed remote update", async ({ page }) => {
    let attempts = 0;
    await page.setViewportSize({ width: 390, height: 844 });
    await installMobileHost(page);
    await page.route("**/api/settings/update", async (route) => {
      const body = route.request().postDataJSON() as { settings?: Record<string, unknown> };
      expect(Object.keys(body.settings || {})).toEqual(["terminalFontSizeRemote"]);
      attempts += 1;
      if (attempts === 1) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "temporary" }),
        });
      } else {
        await route.continue();
      }
    });
    await openApp(page, mock);
    await openMobileSettings(page);
    const picker = page.getByRole("button", { name: "Settings section", exact: true });
    await picker.click();
    await page.getByRole("option", { name: "Terminal", exact: true }).click();
    const font = page.getByRole("spinbutton", { name: "Terminal font size" });
    const original = await font.inputValue();
    await font.fill(original === "18" ? "19" : "18");
    await expect(page.getByRole("alert")).toBeVisible();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.locator(".settings-save-status")).toHaveText("Saved");
    expect(attempts).toBe(2);
    await font.fill(original);
    await expect(page.locator(".settings-save-status")).toHaveText("Saved");
    await page.getByRole("button", { name: /back to workspace/i }).click();
    assertNoErrors(page);
  });

  test("retains an edit through rotation with the section picker open", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installMobileHost(page);
    await openApp(page, mock);
    await openMobileSettings(page);
    const picker = page.getByRole("button", { name: "Settings section", exact: true });
    await expect(picker).toBeVisible();
    await picker.click();
    await expect(page.getByRole("listbox")).toBeVisible();
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(page.getByRole("listbox")).toBeVisible();
    await page.getByRole("option", { name: "Terminal", exact: true }).click();
    const font = page.getByRole("spinbutton", { name: "Terminal font size" });
    await expect(font).toBeVisible();
    const before = await font.inputValue();
    const next = before === "18" ? "19" : "18";
    let acknowledge!: () => void;
    const slowHost = new Promise<void>((done) => {
      acknowledge = done;
    });
    await page.route("**/api/settings/update", async (route) => {
      await slowHost;
      await route.continue();
    });
    try {
      const writing = page.waitForRequest("**/api/settings/update");
      await font.fill(next);
      await writing;
      await expect(page.locator(".settings-save-status")).toHaveText("Saving…");
      await page.evaluate(() => window.__stridetermViewport!.update({ width: 844, height: 390, bottom: 224 }));
      await expect(font).toBeFocused();
      // Leave space for the touch selection handle above the keyboard at y=166.
      await expect.poll(() => font.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(156);
      // iOS also pans the outer document to the focused field. Reproduce that scroll in Chromium.
      await page.evaluate(() => {
        const extent = document.createElement("div");
        extent.id = "test-keyboard-scroll-extent";
        extent.style.cssText = "position:absolute;top:500px;width:1px;height:1px;pointer-events:none";
        document.body.append(extent);
        window.scrollTo(0, 108);
      });
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(108);
      for (const control of [picker, page.getByRole("button", { name: /back to workspace/i }), font]) {
        await expect.poll(() => control.evaluate((el) => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(0);
        await expect.poll(() => control.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(166);
      }
      await page.evaluate(() => {
        document.getElementById("test-keyboard-scroll-extent")?.remove();
        window.scrollTo(0, 0);
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(font).toHaveValue(next);
    } finally {
      acknowledge();
    }
    await expect(page.locator(".settings-save-status")).toHaveText("Saved");
    await page.getByRole("button", { name: /back to workspace/i }).click();
    await openMobileSettings(page);
    await picker.click();
    await page.getByRole("option", { name: "Terminal", exact: true }).click();
    await expect(font).toHaveValue(next);
    assertNoErrors(page);
  });
});
