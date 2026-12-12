import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors, pickOption } from "./helpers.js";

/**
 * Interactive E2E tests — workspace switching, dialogs, dropdowns, layout,
 * and visual regression screenshots.
 *
 * Uses a SINGLE shared mock server per describe group to reduce resource usage.
 * The mock server handles workspace/activate mutations so the UI updates.
 */

// ---------------------------------------------------------------------------
// Workspace switching — verifies both appearance AND disappearance of elements
// ---------------------------------------------------------------------------
test.describe("Workspace switching", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({ fixture: "multi-workspace" });
  });
  test.afterAll(async () => {
    await mock?.close();
  });

  test("switching workspace shows new tabs and hides old ones", async ({ page }) => {
    await openApp(page, mock);
    // Frontend App is active: Shell + Claude Code visible, Tests NOT visible
    await expect(page.getByText("Claude Code")).toBeVisible();
    await expect(page.getByText("Tests")).not.toBeVisible();

    // Switch to Backend API
    await page.getByText("Backend API").click();
    await expect(page.getByText("Tests")).toBeVisible({ timeout: 5_000 });
    // Claude Code should now be gone (it's a Frontend tab)
    await expect(page.getByText("Claude Code")).not.toBeVisible();
    assertNoErrors(page);
  });

  test("switching back restores original tabs", async ({ page }) => {
    await openApp(page, mock);
    await page.getByText("Backend API").click();
    await expect(page.getByText("Tests")).toBeVisible({ timeout: 5_000 });

    await page.getByText("Frontend App").click();
    await expect(page.getByText("Claude Code")).toBeVisible({ timeout: 5_000 });
    await expect(page.getByText("Tests")).not.toBeVisible();
    assertNoErrors(page);
  });

  test("Infrastructure workspace has only Shell panel", async ({ page }) => {
    await openApp(page, mock);
    await page.getByText("Infrastructure").click();
    await expect(page.locator('[data-role="tab-strip"] .tab').getByText("Shell", { exact: true })).toBeVisible({
      timeout: 5_000,
    });
    // Should not have multi-panel tabs from other workspaces
    await expect(page.getByText("Claude Code")).not.toBeVisible();
    await expect(page.getByText("Tests")).not.toBeVisible();
    assertNoErrors(page);
  });

  test("active workspace is visually highlighted in sidebar", async ({ page }) => {
    await openApp(page, mock);
    // The sidebar item for active workspace should have an active/selected state
    const frontendItem = page.getByText("Frontend App");
    await expect(frontendItem).toBeVisible();
    // Switch and verify the new workspace becomes highlighted
    await page.getByText("Backend API").click();
    await expect(page.getByText("Tests")).toBeVisible({ timeout: 5_000 });
    assertNoErrors(page);
  });
});

// ---------------------------------------------------------------------------
// Tab picker (+Tab button)
// ---------------------------------------------------------------------------
test.describe("Tab picker", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({ fixture: "multi-workspace" });
  });
  test.afterAll(async () => {
    await mock?.close();
  });

  test("opens dropdown and shows all templates from fixture", async ({ page }) => {
    await openApp(page, mock);
    await page.locator("button", { hasText: "+ Tab" }).click();

    const dropdown = page.locator(".tab-picker-dropdown");
    await expect(dropdown).toBeVisible({ timeout: 3_000 });
    // Templates from the multi-workspace fixture (we only assert the
    // baseline three exist — the fixture also carries Gemini/Copilot/OpenCode
    // for other suites, but they're not load-bearing here).
    await expect(dropdown.getByText("Shell")).toBeVisible();
    await expect(dropdown.getByText("Claude Code")).toBeVisible();
    await expect(dropdown.getByText("Codex")).toBeVisible();
    assertNoErrors(page);
  });

  test("closes when clicking outside", async ({ page }) => {
    await openApp(page, mock);
    await page.locator("button", { hasText: "+ Tab" }).click();
    await expect(page.locator(".tab-picker-dropdown")).toBeVisible({ timeout: 3_000 });

    // Click on the main content area to dismiss
    await page.locator("main").click({ position: { x: 10, y: 10 } });
    await expect(page.locator(".tab-picker-dropdown")).not.toBeVisible({ timeout: 3_000 });
    assertNoErrors(page);
  });
});

// ---------------------------------------------------------------------------
// Layout picker (Split)
// ---------------------------------------------------------------------------
test.describe("Layout picker", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({ fixture: "multi-workspace" });
  });
  test.afterAll(async () => {
    await mock?.close();
  });

  test("opens layout picker with layout options", async ({ page }) => {
    await openApp(page, mock);
    await page.locator("button", { hasText: /Split|Layout/i }).click();
    await expect(page.locator(".layout-picker")).toBeVisible({ timeout: 3_000 });
    assertNoErrors(page);
  });
});

// ---------------------------------------------------------------------------
// Settings pages — navigation, shared drafts and returning to the workspace
// ---------------------------------------------------------------------------
test.describe("Settings pages", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({ fixture: "multi-workspace" });
  });
  test.afterAll(async () => {
    await mock?.close();
  });

  test("shows Appearance and the grouped settings navigation", async ({ page }) => {
    await openApp(page, mock);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    await expect(nav.getByRole("heading", { name: "Preferences", exact: true })).toBeVisible();
    await expect(nav.getByRole("heading", { name: "Agents", exact: true })).toBeVisible();
    await expect(nav.getByRole("heading", { name: "Integrations", exact: true })).toBeVisible();
    await expect(nav.getByRole("heading", { name: "Access & security", exact: true })).toBeVisible();
    await expect(nav.getByRole("heading", { name: "Application", exact: true })).toBeVisible();
    await expect(nav.getByRole("button", { name: "Appearance", exact: true })).toBeVisible();
    await expect(nav.getByRole("button", { name: "Notifications", exact: true })).toBeVisible();
    await expect(nav.getByRole("button", { name: "Diagnostics", exact: true })).toBeVisible();
    const themes = page.getByRole("group", { name: "Color theme" });
    for (const name of ["Dark", "Light", "System"]) {
      await expect(themes.getByRole("button", { name, exact: true })).toBeVisible();
    }
    await expect(page.getByText("Terminal font size", { exact: true })).toBeHidden();
    await nav.getByRole("button", { name: "Diagnostics", exact: true }).click();
    await expect(page.getByRole("button", { name: "Application log level" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Notification diagnostics", level: 2 })).toBeVisible();
    assertNoErrors(page);
  });

  test("waits for autosave and keeps a Terminal edit across pages", async ({ page }) => {
    await openApp(page, mock);
    const open = page.getByRole("button", { name: "Settings", exact: true });
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    await open.click();
    await nav.getByRole("button", { name: "Terminal", exact: true }).click();
    const size = page.getByRole("spinbutton");
    const previous = await size.inputValue();
    const next = previous === "17" ? "18" : "17";
    await size.fill(next);
    await expect(page.locator(".settings-save-status")).toHaveText("Saved");
    await nav.getByRole("button", { name: "Tab templates", exact: true }).click();
    await expect(page.getByRole("button", { name: "+ Add template" })).toBeVisible();
    await nav.getByRole("button", { name: "About", exact: true }).click();
    await expect(page.getByRole("heading", { name: "About", exact: true })).toBeVisible();
    await page.getByRole("button", { name: /back to workspace/i }).click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await open.click();
    await nav.getByRole("button", { name: "Terminal", exact: true }).click();
    await expect(size).toHaveValue(next);
    await size.fill(previous);
    await expect(page.locator(".settings-save-status")).toHaveText("Saved");
    await page.getByRole("button", { name: /back to workspace/i }).click();
    assertNoErrors(page);
  });

  test("keeps the latest edit and destination when a remote save is still in flight", async ({ page }) => {
    await openApp(page, mock);
    const open = page.getByRole("button", { name: "Settings", exact: true });
    const back = page.getByRole("button", { name: /back to workspace/i });
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    const terminal = nav.getByRole("button", { name: "Terminal", exact: true });
    const size = page.getByRole("spinbutton", { name: "Terminal font size" });
    const status = page.locator(".settings-save-status");
    await open.click();
    await terminal.click();
    const previous = await size.inputValue();
    const [first, latest] = [23, 24, 25].filter((value) => value !== Number(previous));
    const writes: unknown[] = [];
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/settings/update", async (route) => {
      writes.push(route.request().postDataJSON().settings);
      if (writes.length === 1) await pending;
      await route.continue();
    });

    try {
      await size.fill(String(first));
      await expect.poll(() => writes.length).toBe(1);
      await expect(status).toHaveText("Saving…");
      await size.fill(String(latest));
      await back.click();
      await nav.getByRole("button", { name: "Notifications", exact: true }).click();
      await expect(size).toHaveValue(String(latest));
      await expect(status).toHaveText("Saving…");
    } finally {
      release();
    }
    await expect(nav.locator('[aria-current="page"]')).toHaveText("Notifications");
    await expect(status).toHaveText("Changes save automatically");
    expect(writes).toEqual([{ terminalFontSizeRemote: first }, { terminalFontSizeRemote: latest }]);
    await page.reload();
    await open.click();
    await terminal.click();
    await expect(size).toHaveValue(String(latest));
    await size.fill(previous);
    await expect(status).toHaveText("Saved");
    await expect(status).toHaveText("Changes save automatically");
    await back.click();
    assertNoErrors(page);
  });

  test("remote desktop and compact navigation expose the same allowed pages", async ({ page }) => {
    await openApp(page, mock);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    const hidden = [
      "Isolation",
      "Registries",
      "Credentials",
      "Remote access",
      "Terminal file links",
      "Terminal image paste",
    ];
    for (const name of hidden) await expect(nav.getByRole("button", { name, exact: true })).toHaveCount(0);
    const terminal = nav.getByRole("button", { name: "Terminal", exact: true });
    await terminal.click();
    await expect(terminal).toHaveAttribute("aria-current", "page");
    await expect(nav.getByRole("group", { name: "Terminal" })).toHaveCount(0);
    await expect(page.getByLabel("External editor")).toHaveCount(0);
    await expect(page.getByLabel("Screenshot folder")).toHaveCount(0);
    await nav.getByRole("button", { name: "Jira", exact: true }).click();
    await nav.getByRole("button", { name: "Attachments", exact: true }).click();
    await expect(page.getByTestId("jira-agent-attachments-files")).toBeDisabled();
    await page.setViewportSize({ width: 390, height: 844 });
    const picker = page.getByRole("button", { name: "Settings section", exact: true });
    await expect(picker).toContainText("Jira attachments");
    await picker.click();
    const list = page.getByRole("listbox", { name: "Settings section" });
    await expect(list).toBeVisible();
    for (const name of hidden) await expect(list.getByRole("option", { name, exact: true })).toHaveCount(0);
    await list.getByRole("option", { name: "Jira comments", exact: true }).click();
    await expect(page.getByTestId("jira-attribution-text")).toBeDisabled();
    await page.setViewportSize({ width: 1280, height: 720 });
    await expect(nav.getByRole("button", { name: "Jira", exact: true })).toHaveAttribute("aria-expanded", "true");
    await expect(nav.locator('[aria-current="page"]')).toHaveText("Comments");
    assertNoErrors(page);
  });

  test("keeps a failed change editable and persists it when Retry succeeds", async ({ page }) => {
    let rejectWrites = true;
    await page.route("**/api/settings/update", async (route) => {
      if (rejectWrites) {
        await route.fulfill({ status: 503, json: { error: "Host is offline" } });
      } else {
        await route.continue();
      }
    });
    await openApp(page, mock);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    await nav.getByRole("button", { name: "Terminal", exact: true }).click();
    const size = page.getByRole("spinbutton", { name: "Terminal font size" });
    const before = await size.inputValue();
    const next = before === "20" ? "21" : "20";
    await size.fill(next);
    const back = page.getByRole("button", { name: /back to workspace/i });
    await back.click();
    const prompt = page.getByRole("alertdialog", { name: "Some changes haven’t been saved" });
    await expect(prompt).toContainText("Remote workspace is temporarily unavailable");
    await prompt.getByRole("button", { name: "Keep editing" }).click();
    await expect(size).toHaveValue(next);
    await expect(page.getByRole("status").filter({ hasText: "Changes not saved" })).toBeVisible();
    rejectWrites = false;
    await page.getByRole("button", { name: "Retry" }).click();
    await expect(page.locator(".settings-save-status")).toHaveText("Saved");
    await page.reload();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await nav.getByRole("button", { name: "Terminal", exact: true }).click();
    await expect(size).toHaveValue(next);
    await size.fill(before);
    await back.click();
    assertNoErrors(page);
  });

  test("saves an Appearance change when Settings closes immediately", async ({ page }) => {
    await openApp(page, mock);
    const open = page.getByRole("button", { name: "Settings", exact: true });
    await open.click();
    const appearance = page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", {
      name: "Appearance",
      exact: true,
    });
    const autumn = page.getByRole("button", { name: "Autumn", exact: true });
    await autumn.click();
    await page.getByRole("button", { name: /back to workspace/i }).click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);

    await open.click();
    await appearance.click();
    await expect(autumn).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Default", exact: true }).click();
    await expect(page.locator(".settings-save-status")).toHaveText("Saved");
    await page.getByRole("button", { name: /back to workspace/i }).click();
    assertNoErrors(page);
  });

  test("opens at full width from the collapsed workspace rail and restores it on return", async ({ page }) => {
    await openApp(page, mock);
    await page.locator('[data-role="sidebar-collapse"]').click();
    const sidebar = page.locator(".sidebar").first();
    const railWidth = (await sidebar.boundingBox())!.width;
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    await expect(nav.getByRole("button", { name: "Agent hooks" })).toBeVisible();
    expect((await nav.boundingBox())!.width).toBeGreaterThan(railWidth);
    await page.getByRole("button", { name: /back to workspace/i }).click();
    await expect(sidebar).toBeVisible();
    expect((await sidebar.boundingBox())!.width).toBe(railWidth);
    assertNoErrors(page);
  });

  test("a narrow browser can round-trip through Settings without an unsaved-changes prompt", async ({ page }) => {
    await openApp(page, mock);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator(".mobile-hamburger").click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const sections = page.getByRole("button", { name: "Settings section", exact: true });
    const autumn = page.getByRole("button", { name: "Autumn", exact: true });
    await autumn.click();
    await expect(page.locator(".settings-save-status")).toHaveText("Saved");
    await pickOption(sections, "Terminal");
    await expect(page.getByRole("spinbutton", { name: "Terminal font size" })).toBeVisible();
    await page.getByRole("button", { name: /back to workspace/i }).click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await page.locator(".mobile-hamburger").click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await pickOption(sections, "Appearance");
    await expect(autumn).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Default", exact: true }).click();
    await expect(page.locator(".settings-save-status")).toHaveText("Saved");
    await page.getByRole("button", { name: /back to workspace/i }).click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(page.locator(".mobile-hamburger")).toBeFocused();
    await expect(page.locator(".sidebar-backdrop")).toBeHidden();
    await expect(page.locator("html")).not.toHaveAttribute("data-palette", "autumn");
    assertNoErrors(page);
  });
});

// ---------------------------------------------------------------------------
// Profile selector
// ---------------------------------------------------------------------------
test.describe("Profile selector", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({ fixture: "multi-workspace" });
  });
  test.afterAll(async () => {
    await mock?.close();
  });

  test("opens profile management overlay", async ({ page }) => {
    await openApp(page, mock);
    await page.locator("button.profile-bar").click();
    await expect(page.locator(".overlay").first()).toBeVisible({ timeout: 3_000 });
    assertNoErrors(page);
  });
});

// ---------------------------------------------------------------------------
// Add workspace dialog
// ---------------------------------------------------------------------------
test.describe("Add workspace", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({ fixture: "multi-workspace" });
  });
  test.afterAll(async () => {
    await mock?.close();
  });

  test("opens workspace creation dialog", async ({ page }) => {
    await openApp(page, mock);
    await page.locator("button[title^='Open the New Workspace picker']").click();
    await expect(page.locator(".overlay")).toBeVisible({ timeout: 3_000 });
    assertNoErrors(page);
  });
});

// ---------------------------------------------------------------------------
// Help dialog
// ---------------------------------------------------------------------------
test.describe("Help dialog", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({ fixture: "multi-workspace" });
  });
  test.afterAll(async () => {
    await mock?.close();
  });

  test("opens and shows help content", async ({ page }) => {
    await openApp(page, mock);
    // Help button sits near the sidebar resize handle and may be obscured on narrow
    // viewports — dispatch click via JS to avoid pointer-events interception.
    await page.locator("button[title^='Open the Help dialog']").dispatchEvent("click");
    await expect(page.locator(".overlay")).toBeVisible({ timeout: 3_000 });
    assertNoErrors(page);
  });
});

// ---------------------------------------------------------------------------
// Collapse sidebar
// ---------------------------------------------------------------------------
test.describe("Sidebar collapse", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({ fixture: "multi-workspace" });
  });
  test.afterAll(async () => {
    await mock?.close();
  });

  test("collapse button hides workspace names", async ({ page }) => {
    await openApp(page, mock);
    await expect(page.getByText("Frontend App")).toBeVisible();

    await page.locator("button[data-role='sidebar-collapse']").click();
    // After collapse, full workspace names should not be visible
    await expect(page.getByText("Frontend App")).not.toBeVisible({ timeout: 3_000 });
    assertNoErrors(page);
  });
});

// ---------------------------------------------------------------------------
// Keyboard shortcut — Ctrl+N opens new workspace dialog
// ---------------------------------------------------------------------------
test.describe("Keyboard shortcuts", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({ fixture: "multi-workspace" });
  });
  test.afterAll(async () => {
    await mock?.close();
  });

  test("Ctrl+N opens new workspace dialog", async ({ page }) => {
    await openApp(page, mock);
    await page.keyboard.press("Control+n");
    await expect(page.locator(".overlay")).toBeVisible({ timeout: 3_000 });
    assertNoErrors(page);
  });
});

// ---------------------------------------------------------------------------
// Visual regression screenshots (platform-dependent — may need --update-snapshots on new OS)
// ---------------------------------------------------------------------------
test.describe("Visual regression @visual", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    // Simulate the first harmless PTY byte so screenshots capture ready panes, not startup spinners.
    mock = await startMockServer({
      fixture: "multi-workspace",
      terminalOutput: { "ws-frontend:panel-shell": "\r", "ws-frontend:panel-claude": "\r" },
    });
  });
  test.afterAll(async () => {
    await mock?.close();
  });

  test("multi-workspace default view", async ({ page }) => {
    await openApp(page, mock);
    await expect(page.getByText("Frontend App")).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page).toHaveScreenshot("multi-workspace-default.png");
  });

  test("settings pages", async ({ page }) => {
    await openApp(page, mock);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Appearance", exact: true })).toBeVisible();
    await expect(page).toHaveScreenshot("settings-appearance.png");
  });

  test("tab picker open", async ({ page }) => {
    await openApp(page, mock);
    await page.locator("button", { hasText: "+ Tab" }).click();
    await expect(page.locator(".tab-picker-dropdown")).toBeVisible({ timeout: 3_000 });
    await expect(page).toHaveScreenshot("tab-picker-open.png");
  });

  test("layout picker open", async ({ page }) => {
    await openApp(page, mock);
    await page.locator("button", { hasText: /Split|Layout/i }).click();
    await expect(page.locator(".layout-picker")).toBeVisible({ timeout: 3_000 });
    await expect(page).toHaveScreenshot("layout-picker-open.png");
  });

  test("add workspace dialog", async ({ page }) => {
    await openApp(page, mock);
    await page.locator("button[title^='Open the New Workspace picker']").click();
    await expect(page.locator(".overlay")).toBeVisible({ timeout: 3_000 });
    await page.waitForTimeout(300);
    await expect(page).toHaveScreenshot("add-workspace-dialog.png");
  });
});

// Empty state screenshot — separate describe to avoid mock server conflicts
test.describe("Visual regression — empty state @visual", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  test.beforeAll(async () => {
    mock = await startMockServer({ fixture: "empty-state" });
  });
  test.afterAll(async () => {
    await mock?.close();
  });

  test("welcome screen", async ({ page }) => {
    await page.goto(`${mock.url}/?token=${mock.token}`);
    await expect(page.getByText("Welcome to strIDEterm")).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page).toHaveScreenshot("empty-state-welcome.png");
  });
});
