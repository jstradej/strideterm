import { expect, test, type Page } from "@playwright/test";
import { assertNoRendererErrors, closeApp, launchApp, relaunchApp, type LaunchedApp } from "./helpers.js";

const openSettings = (page: Page) => page.getByRole("button", { name: "Settings", exact: true }).click();
async function openSection(page: Page, name: string) {
  const section = page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name, exact: true });
  await section.click();
  await expect(page.getByRole("heading", { name, exact: true, level: 1 })).toBeVisible();
  await expect(section).toHaveAttribute("aria-current", "page");
}

test.describe("Desktop settings", () => {
  let launched: LaunchedApp | undefined;
  test.beforeEach(async () => {
    launched = await launchApp("empty");
  });
  test.afterEach(async () => {
    await closeApp(launched);
  });

  test("opens every desktop section through the sidebar", async () => {
    const { page } = launched!;
    await openSettings(page);
    const sections = [
      "Appearance",
      "Terminal",
      "Git",
      "Tab templates",
      "Agents & automations",
      "Notifications",
      "Jira",
      "SSH",
      "Telegram",
      "Registries",
      "Remote access",
      "Credentials",
      "Diagnostics",
      "About",
    ];
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    await expect(nav.getByRole("button")).toHaveCount(sections.length);
    const connections = nav
      .locator("section")
      .filter({ has: page.getByRole("heading", { name: "Connections", exact: true }) });
    await expect(connections.getByRole("button")).toHaveText([
      "Jira",
      "SSH",
      "Telegram",
      "Registries",
      "Remote access",
      "Credentials",
    ]);
    const main = page.getByRole("main");
    const expectedFont = await main.evaluate((element) => getComputedStyle(element).fontFamily);
    for (const name of sections) {
      await openSection(page, name);
      const title = main.getByRole("heading", { level: 1 });
      await expect(title).toHaveCount(1);
      await expect(title).toHaveCSS("font-family", expectedFont);
      if (name === "Jira") await expect(main.getByRole("button", { name: "Add connection" })).toBeVisible();
      for (const heading of await main.locator(".settings-section-heading").all()) {
        await expect(heading).toHaveCSS("font-family", expectedFont);
        await expect(heading).toHaveCSS("font-size", "14px");
        await expect(heading).toHaveCSS("font-weight", "600");
      }
    }
    await page.keyboard.press("Escape");
    await expect(page.getByRole("region", { name: "Settings" })).toHaveCount(0);
    assertNoRendererErrors(launched!);
  });

  test("persists preferences and template changes across a desktop restart", async () => {
    let { page } = launched!;
    await openSettings(page);
    await openSection(page, "Tab templates");
    await page.getByRole("button", { name: "+ Add template" }).click();
    const row = page.locator(".template-row").last();
    await row.getByPlaceholder("Title").fill("Integration console");
    await row.getByPlaceholder("Command").fill("echo settings-test");
    await openSection(page, "Terminal");
    await page.getByRole("spinbutton", { name: "Terminal font size" }).fill("19");
    await page.getByRole("button", { name: /back to workspace/i }).click();
    await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
    assertNoRendererErrors(launched!);

    const dataDir = launched!.dataDir;
    await closeApp(launched);
    launched = undefined;
    launched = await relaunchApp(dataDir);
    page = launched.page;
    await openSettings(page);
    await openSection(page, "Terminal");
    await expect(page.getByRole("spinbutton", { name: "Terminal font size" })).toHaveValue("19");
    await openSection(page, "Tab templates");
    await expect(page.getByPlaceholder("Title").last()).toHaveValue("Integration console");
    await expect(page.getByPlaceholder("Command").last()).toHaveValue("echo settings-test");
    assertNoRendererErrors(launched);
  });

  test("combines edits from two desktop windows to the same template", async () => {
    const { app, page } = launched!;
    const openingWindow = app.waitForEvent("window");
    await page.evaluate(() => window.strideterm.createWindow("default"));
    const second = await openingWindow;
    for (const windowPage of [page, second]) {
      await openSettings(windowPage);
      await openSection(windowPage, "Tab templates");
    }
    // Both editors start from the same acknowledged template.
    await Promise.all([
      page.getByPlaceholder("Title").first().fill("Team shell"),
      second.getByPlaceholder("Command").first().fill("echo shared-settings"),
    ]);
    for (const windowPage of [page, second]) {
      await expect(windowPage.locator(".settings-save-status")).toHaveText("Saved");
      await windowPage.getByRole("button", { name: /back to workspace/i }).click();
      await openSettings(windowPage);
      await openSection(windowPage, "Tab templates");
      await expect(windowPage.getByPlaceholder("Title").first()).toHaveValue("Team shell");
      await expect(windowPage.getByPlaceholder("Command").first()).toHaveValue("echo shared-settings");
    }
    assertNoRendererErrors(launched!);
  });

  test("keeps an unsubmitted registry connection until the user chooses to discard it", async () => {
    const { page } = launched!;
    await openSettings(page);
    await openSection(page, "Registries");
    await page.getByTestId("registry-label").fill("Draft registry");
    const back = page.getByRole("button", { name: /back to workspace/i });
    await back.click();
    await page.getByRole("button", { name: "Keep editing" }).click();
    await expect(page.getByTestId("registry-label")).toHaveValue("Draft registry");
    await page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "About" }).click();
    await page.getByRole("button", { name: "Discard changes" }).click();
    await expect(page.getByRole("heading", { name: "About", exact: true })).toBeVisible();
    await openSection(page, "Registries");
    await expect(page.getByTestId("registry-label")).toBeEmpty();
    assertNoRendererErrors(launched!);
  });
});
