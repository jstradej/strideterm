import { expect, test, type Page } from "@playwright/test";
import { assertNoRendererErrors, closeApp, launchApp, relaunchApp, type LaunchedApp } from "./helpers.js";

const openSettings = (page: Page) => page.getByRole("button", { name: "Settings", exact: true }).click();
const branches: Partial<Record<string, string[]>> = {
  Terminal: ["Font size", "File links", "Image paste"],
  Isolation: ["Settings", "Registries"],
  Jira: ["Connections", "Comments", "Attachments"],
  SSH: ["Settings", "Hosts", "Keys"],
};

async function openSection(page: Page, name: string) {
  const section = page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name, exact: true });
  await section.click();
  const first = branches[name]?.[0];
  if (first) {
    await expect(section).toHaveAttribute("aria-expanded", "true");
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

  test("opens every desktop page through the sidebar with one active item and no global Save", async () => {
    const { page } = launched!;
    await openSettings(page);
    const groups = {
      Preferences: ["Appearance", "Terminal", "Git", "Tab templates", "Notifications"],
      Agents: ["Isolation", "Agent hooks", "Automations"],
      Integrations: ["Jira", "GitHub", "GitLab", "Gitea", "Azure DevOps", "Telegram"],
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
    const current = nav.locator('[aria-current="page"]');
    const title = main.getByRole("heading", { level: 1 });
    const checkPage = async (label: string, heading: string) => {
      await expect(current).toHaveText([label]);
      await expect(title).toHaveText([heading]);
      await expect(title).toHaveCSS("font-family", expectedFont);
      await expect(
        page
          .getByRole("region", { name: "Settings", exact: true })
          .getByRole("button", { name: /^save(?: changes)?$/i }),
      ).toHaveCount(0);
      for (const section of await main.locator(".settings-section-heading").all()) {
        await expect(section).toHaveCSS("font-family", expectedFont);
        await expect(section).toHaveCSS("font-size", "14px");
        await expect(section).toHaveCSS("font-weight", "600");
      }
    };
    const expandedSections: string[] = [];
    for (const name of sections) {
      await openSection(page, name);
      const children = branches[name];
      if (children) expandedSections.push(name);
      await expect(nav.getByRole("group")).toHaveCount(expandedSections.length);
      for (const section of expandedSections) {
        await expect(nav.getByRole("group", { name: section, exact: true })).toBeVisible();
      }
      if (!children) {
        await checkPage(name, name);
        continue;
      }
      const group = nav.getByRole("group", { name, exact: true });
      await expect(group.getByRole("button")).toHaveText(children);
      for (const child of children) {
        if (child !== children[0]) await group.getByRole("button", { name: child, exact: true }).click();
        await checkPage(child, name + " " + child.toLowerCase());
      }
    }
    await page.keyboard.press("Escape");
    await expect(page.getByRole("region", { name: "Settings" })).toHaveCount(0);
    assertNoRendererErrors(launched!);
  });

  test("opens provider connections and returns to the selected settings page", async () => {
    const { page } = launched!;
    await openSettings(page);
    for (const name of ["GitHub", "GitLab", "Gitea", "Azure DevOps"]) {
      await openSection(page, name);
      const add = page.getByRole("main").getByRole("button", { name: "Add connection" });
      await add.click();
      const dialog = page.locator(".dialog").filter({ hasText: "Use this connection" });
      await expect(dialog.locator(".eyebrow")).toContainText(name);
      await page.locator(".overlay:visible").click({ position: { x: 4, y: 4 } });
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(add).toBeVisible();
      await expect(page.getByRole("heading", { name, exact: true, level: 1 })).toBeVisible();
    }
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
    const delays = [
      ["Prompt quiet", "1250", "1.25 s"],
      ["Agent idle", "18000", "18 s"],
      ["Agent idle fast", "9000", "9 s"],
      ["Alert cooldown", "0", "0 s"],
    ];
    const timer = (name: string) => main.getByRole("spinbutton", { name: name + " (ms)", exact: true });
    await timer("Prompt quiet").fill("0");
    await expect(main.getByRole("alert")).toContainText("Prompt quiet");
    await expect(main.getByRole("button", { name: "Retry" })).toHaveCount(0);
    for (const [label, delay, seconds] of delays) {
      await timer(label).fill(delay);
      await expect(main.getByText(seconds, { exact: true })).toBeVisible();
    }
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
    for (const [label, delay] of delays) await expect(timer(label)).toHaveValue(delay);
    await openSection(page, "Diagnostics");
    await expect(main.getByRole("button", { name: "Application log level" })).toHaveText("info");
    assertNoRendererErrors(launched!);
  });

  test("blocks invalid edits before navigation, then lets the user fix or discard them", async () => {
    const { page } = launched!;
    await openSettings(page);
    await openSection(page, "Terminal");
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    const size = page.getByRole("spinbutton", { name: "Terminal font size" });
    const main = page.getByRole("main");
    const next = (await size.inputValue()) === "22" ? "21" : "22";
    const links = nav.getByRole("button", { name: "File links" });
    await size.fill("7");
    await links.click();
    await expect(main.getByRole("alert")).toContainText("8 to 32 px");
    await expect(main.getByRole("button", { name: "Retry" })).toHaveCount(0);
    await expect(nav.locator('[aria-current="page"]')).toHaveText("Font size");
    await expect(main.locator(".terminal-preview")).toHaveCount(0);
    await size.fill(next);
    await links.press("Enter");
    await expect(main.getByLabel("External editor")).toBeVisible();
    await expect(main.getByRole("alert")).toHaveCount(0);
    await nav.getByRole("button", { name: "Font size" }).press("Enter");
    await expect(size).toHaveValue(next);

    await size.fill("33");
    await page.keyboard.press("Escape");
    const prompt = page.getByRole("alertdialog", { name: "Some changes haven’t been saved" });
    await expect(prompt.getByRole("button", { name: "Keep editing" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(prompt).toHaveCount(0);
    await expect(size).toHaveValue("33");
    await page.getByRole("button", { name: /back to workspace/i }).click();
    await prompt.getByRole("button", { name: "Leave without saving" }).click();
    await openSettings(page);
    await openSection(page, "Terminal");
    await expect(size).toHaveValue(next);
    assertNoRendererErrors(launched!);
  });

  test("keeps agent preferences independent of the global automation pause", async () => {
    const { page } = launched!;
    await openSettings(page);
    await openSection(page, "Agent hooks");
    const main = page.getByRole("main");
    const hook = main.getByRole("checkbox", { name: "Agent notification hook", exact: true });
    const initial = await hook.isChecked();
    await hook.click();
    await openSection(page, "Automations");
    await expect(main.getByRole("checkbox")).toHaveCount(0);
    await expect(main.locator(".settings-save-status")).toHaveCount(0);
    const pause = main.getByRole("button", { name: "Pause automations" });
    const resume = main.getByRole("button", { name: "Resume automations" });
    await pause.click();
    await expect(resume).toHaveAttribute("aria-pressed", "true");
    await openSection(page, "Agent hooks");
    await expect(hook).toBeChecked({ checked: !initial });
    await hook.click();
    await page.getByRole("button", { name: /back to workspace/i }).click();
    await openSettings(page);
    await openSection(page, "Automations");
    await resume.click();
    await expect(pause).toHaveAttribute("aria-pressed", "false");
    await openSection(page, "Agent hooks");
    await expect(hook).toBeChecked({ checked: initial });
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
    await openSection(page, "Isolation");
    const registries = page.getByRole("group", { name: "Isolation" }).getByRole("button", { name: "Registries" });
    await registries.click();
    await page.getByTestId("registry-label").fill("Draft registry");
    const back = page.getByRole("button", { name: /back to workspace/i });
    await back.click();
    await page.getByRole("button", { name: "Keep editing" }).click();
    await expect(page.getByTestId("registry-label")).toHaveValue("Draft registry");
    await page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "About" }).click();
    await page.getByRole("button", { name: "Discard changes" }).click();
    await expect(page.getByRole("heading", { name: "About", exact: true })).toBeVisible();
    await openSection(page, "Isolation");
    await registries.click();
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
    for (const [section, items] of Object.entries(branches)) {
      for (const child of items ?? []) {
        const name = section + " " + child.toLowerCase();
        await picker.click();
        await page.getByRole("option", { name, exact: true }).click();
        await expect(page.getByRole("heading", { name, level: 1, exact: true })).toBeVisible();
        await expect(picker).toContainText(name);
        await expect(page.getByRole("navigation", { name: "Settings sections" })).toBeHidden();
      }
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
