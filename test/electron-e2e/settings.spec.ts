import { expect, test, type Page } from "@playwright/test";
import { assertNoRendererErrors, closeApp, launchApp, relaunchApp, type LaunchedApp } from "./helpers.js";

const openSettings = (page: Page) => page.getByRole("button", { name: "Settings", exact: true }).click();
async function openSection(page: Page, name: string) {
  const section = page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name, exact: true });
  await section.click();
  if (name === "SSH" || name === "Jira" || name === "Terminal") {
    await expect(section).toHaveAttribute("aria-expanded", "true");
    const first = name === "SSH" ? "Settings" : name === "Terminal" ? "Font size" : "Connections";
    await expect(page.getByRole("heading", { name: name + " " + first.toLowerCase(), level: 1 })).toBeVisible();
    await expect(page.getByRole("group", { name, exact: true }).getByRole("button", { name: first })).toHaveAttribute(
      "aria-current",
      "page",
    );
    return;
  }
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
    const groups = {
      Preferences: ["Appearance", "Terminal", "Git", "Tab templates", "Notifications"],
      Agents: ["Isolation", "Agent hooks", "Automations", "Registries"],
      Integrations: ["Jira", "Telegram"],
      "Access & security": ["SSH", "Remote access", "Credentials"],
      Application: ["Diagnostics", "About"],
    };
    const sections = Object.values(groups).flat();
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    await expect(nav.getByRole("heading")).toHaveText(Object.keys(groups));
    for (const [label, items] of Object.entries(groups)) {
      const group = nav.locator("section").filter({ has: page.getByRole("heading", { name: label, exact: true }) });
      await expect(group.getByRole("button")).toHaveText(items);
    }
    const main = page.getByRole("main");
    const expectedFont = await main.evaluate((element) => getComputedStyle(element).fontFamily);
    for (const name of sections) {
      await openSection(page, name);
      const title = main.getByRole("heading", { level: 1 });
      await expect(title).toHaveCount(1);
      await expect(main.getByRole("button", { name: /^save(?: changes)?$/i })).toHaveCount(0);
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

  test("persists basic preferences across sections without carrying over the save indicator", async () => {
    const { page } = launched!;
    await openSettings(page);
    const main = page.getByRole("main");
    const status = main.locator(".settings-save-status");
    const terminal = page.getByRole("group", { name: "Terminal", exact: true });
    await openSection(page, "Terminal");
    await main.getByLabel("Terminal font size").fill("18");
    await expect(main.locator(".terminal-preview pre")).toHaveCSS("font-size", "18px");
    await terminal.getByRole("button", { name: "File links" }).click();
    await main.getByLabel("External editor", { exact: true }).fill("code");
    await main.locator('input[value="command"]').check();
    await main.locator(".path-opener-command input").fill("code ${path}");
    await expect(main.getByText("File links go to", { exact: false })).toContainText("code");
    await main.getByText("Command examples").click();
    await expect(main.getByText("Neovim", { exact: false }).last()).toBeVisible();
    await terminal.getByRole("button", { name: "Image paste" }).click();
    await main.getByLabel("Screenshot folder").fill("screenshots");
    await openSection(page, "Git");
    await expect(status).toHaveText("Changes save automatically");
    const git = main.getByRole("checkbox", { name: "Show all actions" });
    const wasChecked = await git.isChecked();
    await git.click();
    await expect(status).toHaveText("Saved");
    await openSection(page, "Isolation");
    await expect(status).toHaveText("Changes save automatically");
    const isolate = page.getByTestId("isolate-new-workspaces");
    const wasIsolated = await isolate.isChecked();
    await isolate.click();
    await openSection(page, "Notifications");
    const timers = main.getByRole("spinbutton");
    const delays = ["1000", "18000", "9000", "0"];
    for (const [index, delay] of delays.entries()) await timers.nth(index).fill(delay);
    await openSection(page, "Diagnostics");
    await main.getByRole("button", { name: "Application log level" }).click();
    await page.getByRole("option", { name: "info", exact: true }).click();
    await page.getByRole("button", { name: /back to workspace/i }).click();
    await openSettings(page);
    await openSection(page, "Terminal");
    await expect(main.getByLabel("Terminal font size")).toHaveValue("18");
    await terminal.getByRole("button", { name: "File links" }).click();
    await expect(main.getByLabel("External editor", { exact: true })).toHaveValue("code");
    await expect(main.locator(".path-opener-command input")).toHaveValue("code ${path}");
    await terminal.getByRole("button", { name: "Image paste" }).click();
    await expect(main.getByLabel("Screenshot folder")).toHaveValue("screenshots");
    await openSection(page, "Git");
    await expect(git).toBeChecked({ checked: !wasChecked });
    await openSection(page, "Isolation");
    await expect(isolate).toBeChecked({ checked: !wasIsolated });
    await openSection(page, "Notifications");
    for (const [index, delay] of delays.entries()) await expect(timers.nth(index)).toHaveValue(delay);
    await openSection(page, "Diagnostics");
    await expect(main.getByRole("button", { name: "Application log level" })).toHaveText("info");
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

  test("keeps SSH defaults separate from the host and key editors", async () => {
    const { page } = launched!;
    await openSettings(page);
    const main = page.getByRole("main");
    const button = (name: string) => main.getByRole("button", { name, exact: true });
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    const tab = (name: string) => nav.getByRole("button", { name, exact: true });
    await openSection(page, "SSH");
    await expect(nav.getByRole("group", { name: "SSH" }).getByRole("button")).toHaveText(["Settings", "Hosts", "Keys"]);
    await expect(main.getByRole("tablist")).toHaveCount(0);
    await main.locator(".custom-select__button").click();
    await page.getByRole("option", { name: /Built-in SSH/ }).click();
    await tab("Hosts").click();
    await button("+ Add host").click();
    await expect(main.locator(".settings-save-status")).toHaveCount(0);
    await expect(main.getByRole("button", { name: /^Save\b/ })).toHaveText(["Save host"]);
    await expect(main.locator(".ssh-host-editor .custom-select__button").first()).toContainText("Built-in SSH");
    const host = page.getByPlaceholder("server.example.com or prod");
    await host.fill("dev.example.test");
    await tab("SSH").click();
    await expect(tab("SSH")).toHaveAttribute("aria-expanded", "false");
    await expect(host).toHaveValue("dev.example.test");
    await tab("SSH").click();
    await tab("Keys").click();
    await page.getByRole("button", { name: "Keep editing" }).click();
    await expect(tab("Hosts")).toHaveAttribute("aria-current", "page");
    await expect(host).toHaveValue("dev.example.test");
    await page.getByPlaceholder("alice").fill("demo");
    await main.locator(".ssh-host-editor .custom-select__button").nth(1).click();
    await page.getByRole("option", { name: "Key stored in strIDEterm", exact: true }).click();
    await button("Import…").click();
    await expect(main.getByRole("heading", { name: "Import SSH key" })).toBeVisible();
    await expect(button("Save host")).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(host).toHaveValue("dev.example.test");
    await button("Generate…").click();
    await button("Back to host").click();
    await expect(host).toHaveValue("dev.example.test");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Keep editing" }).click();
    await expect(host).toHaveValue("dev.example.test");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Discard changes" }).click();
    await expect(button("+ Add host")).toBeVisible();
    await button("+ Add host").click();
    await host.fill("saved.example.test");
    await page.getByPlaceholder("alice").fill("demo");
    await button("Save host").click();
    await expect(main.locator(".ssh-host-card")).toContainText("saved.example.test");
    await tab("Keys").click();
    await button("Generate").click();
    await button("Back to keys").click();
    await button("Import key…").click();
    await button("Back to keys").click();
    await tab("Hosts").click();
    await expect(main.locator(".ssh-host-card")).toHaveCount(1);
    assertNoRendererErrors(launched!);
  });

  test("lists nested settings by their full name in compact windows", async () => {
    const { page } = launched!;
    await page.setViewportSize({ width: 695, height: 630 });
    await page.locator(".mobile-hamburger").click();
    await openSettings(page);
    const picker = page.getByRole("button", { name: "Settings section", exact: true });
    for (const name of [
      "Terminal font size",
      "Terminal file links",
      "Terminal image paste",
      "SSH hosts",
      "SSH keys",
      "SSH settings",
      "Jira comments",
      "Jira attachments",
      "Jira connections",
    ]) {
      await picker.click();
      await page.getByRole("option", { name, exact: true }).click();
      await expect(page.getByRole("heading", { name, level: 1, exact: true })).toBeVisible();
      await expect(picker).toContainText(name);
    }
    assertNoRendererErrors(launched!);
  });

  test("keeps one explicit action for each Jira setup type and Telegram bot", async () => {
    const { page } = launched!;
    await openSettings(page);
    const main = page.getByRole("main");
    const button = (name: string) => main.getByRole("button", { name, exact: true });
    await openSection(page, "Jira");
    for (const type of [/Jira Cloud/, /Data Center/, /API gateway/]) {
      await button("Add connection").click();
      await main.locator(".jira-setup__type .custom-select__button").click();
      await page.getByRole("option", { name: type }).click();
      await page.getByPlaceholder("Engineering Jira").fill("Example");
      await button("Continue").click();
      await expect(main.getByRole("button", { name: /^Save\b/ })).toHaveText(["Save connection"]);
      await expect(main.locator(".settings-save-status")).toHaveCount(0);
      await button("Cancel").click();
    }
    const jira = page.getByRole("group", { name: "Jira", exact: true });
    await expect(jira.getByRole("button")).toHaveText(["Connections", "Comments", "Attachments"]);
    await jira.getByRole("button", { name: "Comments" }).click();
    await page.getByTestId("jira-attribution-text").fill("By {user}");
    await page.getByTestId("jira-attribution-after").check();
    await jira.getByRole("button", { name: "Attachments" }).click();
    await page.getByTestId("jira-agent-attachments-files").fill("17");
    await page.getByTestId("jira-agent-attachments-megabytes").fill("23");
    await expect(main.locator(".settings-save-status")).toHaveText("Saved");
    await openSection(page, "Telegram");
    await button("+ Add connection").click();
    await page.getByPlaceholder("My Telegram bot").fill("Draft");
    await expect(main.locator(".settings-save-status")).toHaveCount(0);
    await expect(main.getByRole("button", { name: /save|verify and add/i })).toHaveText(["Verify and add connection"]);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Keep editing" }).click();
    await expect(page.getByPlaceholder("My Telegram bot")).toHaveValue("Draft");
    await button("Cancel").click();
    await openSection(page, "Jira");
    await jira.getByRole("button", { name: "Comments" }).click();
    await expect(page.getByTestId("jira-attribution-text")).toHaveValue("By {user}");
    await expect(page.getByTestId("jira-attribution-after")).toBeChecked();
    await jira.getByRole("button", { name: "Attachments" }).click();
    await expect(page.getByTestId("jira-agent-attachments-files")).toHaveValue("17");
    await expect(page.getByTestId("jira-agent-attachments-megabytes")).toHaveValue("23");
    assertNoRendererErrors(launched!);
  });

  test("returns from remote access modes and protects unapplied connection changes", async () => {
    const { page } = launched!;
    await openSettings(page);
    await openSection(page, "Remote access");
    const remote = page.locator(".remote-access-dialog");
    const close = remote.locator(".remote-access__header-actions").getByRole("button", { name: "Close" });
    for (const [row, mode] of [
      ["mobile", "Mobile"],
      ["hosting", "Desktops"],
      ["browser", "LAN"],
    ] as const) {
      await page.getByTestId(`remote-row-${row}`).getByRole("button", { name: "Open", exact: true }).click();
      await expect(remote.locator(".remote-mode-tab--active")).toHaveText(mode);
      await close.click();
      await expect(page.getByRole("heading", { name: "Remote access", exact: true })).toBeVisible();
    }
    await page.getByTestId("remote-open-sessions").click();
    await expect(page.getByTestId("remote-sessions-toggle")).toHaveAttribute("aria-expanded", "true");
    await remote.getByRole("button", { name: "Cloudflare", exact: true }).click();
    await remote.getByPlaceholder(/empty for PATH/).fill("example");
    await expect(remote.getByRole("button", { name: "Use path", exact: true })).toBeVisible();
    await remote.getByRole("button", { name: "VPS / Custom", exact: true }).click();
    const url = remote.getByPlaceholder("https://strideterm.example.com");
    await url.fill("https://remote.example.test");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Keep editing" }).click();
    await expect(url).toHaveValue("https://remote.example.test");
    await close.click();
    await page.getByRole("button", { name: "Discard changes" }).click();
    await expect(remote).toHaveCount(0);
    await expect(page.getByTestId("remote-overview")).toBeVisible();
    assertNoRendererErrors(launched!);
  });
});
