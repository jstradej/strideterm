import { test, expect, type Locator, type Page } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

/** Usage-limit warning and agent handoff in the mobile WebView and from the desktop tab menu. */

const SESSION = "ws-frontend:panel-claude";
let mock: Awaited<ReturnType<typeof startMockServer>>;

test.afterEach(async ({ page }) => {
  await page.close();
  await mock?.close();
});

async function start(fixture: string) {
  mock = await startMockServer({ fixture });
}

async function expectNoHorizontalOverflow(page: Page, locator: Locator) {
  const box = await locator.evaluate((el) => ({
    overflow: el.scrollWidth - el.clientWidth,
    right: el.getBoundingClientRect().right,
    width: window.innerWidth,
  }));
  expect(box.overflow).toBeLessThanOrEqual(0);
  expect(box.right).toBeLessThanOrEqual(box.width);
}

async function expectTouchTarget(locator: Locator) {
  const box = (await locator.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(44);
}

test.describe("Mobile WebView at 360 px", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 360, height: 740 } });

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      window.StridetermHost = { postMessage() {} };
      window.StridetermViewport = { postMessage() {} };
    });
  });

  test("goes from the warning banner to a finished handoff", async ({ page }) => {
    await start("usage-warning");
    await openApp(page, mock);
    const banner = page.getByTestId("usage-limit-banner");
    await expect(banner).toContainText("Claude 5-hour limit 92% used");
    await expect(banner).toContainText("2 agents on this sign-in");
    await expectNoHorizontalOverflow(page, banner);
    const handOver = banner.getByRole("button", { name: "Hand over…" });
    await expectTouchTarget(handOver);
    await expectTouchTarget(banner.getByRole("button", { name: /^Dismiss/ }));

    await handOver.tap();
    const dialog = page.getByRole("dialog", { name: "Hand over to another agent" });
    await expect(dialog.getByRole("button", { name: "Agent for the new tab" })).toHaveText(/Codex CLI/);
    await expect(dialog.getByRole("checkbox", { name: "Ask the agent for a summary first" })).toBeChecked();
    await expectNoHorizontalOverflow(page, dialog);
    await expectTouchTarget(dialog.getByRole("button", { name: "Agent for the new tab" }));
    // The warning also lists a tab of a workspace that is not on screen.
    await expect(dialog).toContainText("Codex · Backend API");
    await expect(dialog).not.toContainText("A closed tab");
    await dialog.getByRole("checkbox", { name: "Codex · Backend API" }).uncheck();

    // With the keyboard up the dialog scrolls and the submit button stays reachable above it.
    const note = dialog.getByRole("textbox", { name: "Note for the next agent" });
    await note.fill("Finish the tests");
    await page.evaluate(() => {
      window.__stridetermViewport!.update({ width: window.innerWidth, height: window.innerHeight, bottom: 340 });
    });
    const submit = dialog.getByRole("button", { name: "Hand over" });
    await expectTouchTarget(submit);
    await submit.scrollIntoViewIfNeeded();
    await expect
      .poll(async () => (await submit.boundingBox())!.y + (await submit.boundingBox())!.height)
      .toBeLessThanOrEqual(400);
    await submit.tap();

    // The dialog is named after the state of the handoff from here on.
    const progress = page.locator(".agent-handoff");
    await expect(progress.getByRole("button", { name: "Don't wait" })).toBeVisible();
    expect(mock.agentHandoffStarts[0]).toMatchObject({
      sessionId: SESSION,
      mode: "ask",
      target: { kind: "new-tab", provider: "codex" },
      note: "Finish the tests",
    });
    mock.publishOperations({
      running: [
        {
          operationId: "mock-handoff-1",
          kind: "agent.handoff",
          profileId: "default",
          step: "waiting-agent",
          workspaceId: "ws-frontend",
          startedAt: new Date().toISOString(),
        },
      ],
      lastResults: [],
    });
    await expect(progress).toContainText("The agent is writing its summary…");
    await page.evaluate(() => {
      window.__stridetermViewport!.update({ width: window.innerWidth, height: window.innerHeight, bottom: 0 });
    });
    const skip = progress.getByRole("button", { name: "Don't wait" });
    await expectTouchTarget(skip);
    await skip.tap();
    await expect.poll(() => mock.agentHandoffStarts.length).toBe(2);
    expect(mock.agentHandoffStarts[1]).toMatchObject({ sessionId: SESSION, mode: "snapshot" });
    expect(mock.agentHandoffStarts[1]!.idempotencyKey).toBe(mock.agentHandoffStarts[0]!.idempotencyKey);

    // The mock numbers every start; the runtime answers a skip with the first operation's id instead.
    await expect(progress).toContainText("Starting…");
    const finished = {
      operationId: "mock-handoff-2",
      kind: "agent.handoff",
      profileId: "default",
      workspaceId: "ws-frontend",
      finishedAt: new Date().toISOString(),
      result: {
        sourceSessionId: SESSION,
        sourceProvider: "claude",
        directory: ".strideterm/handoffs/20260101-100000-abcdef",
        summary: false,
        noSummary: "skipped",
        target: "new-tab",
        targetSessionId: SESSION,
        targetProvider: "codex",
      },
    };
    mock.publishOperations({ running: [], lastResults: [] });
    mock.publishOperationFinished(finished);
    await expect(progress).toContainText("You chose not to wait for the agent.");
    await progress.getByRole("button", { name: "Close" }).tap();
    await page.locator('[data-role="notification-bell"]:visible').tap();
    const center = page.locator(".notification-center");
    await center.getByRole("button", { name: /Show activity/ }).tap();
    await expect(center).toContainText(".strideterm/handoffs/20260101-100000-abcdef");
    await expectNoHorizontalOverflow(page, center);

    // The entry leads to the tab that carries on.
    const trigger = page.locator("[data-role='mobile-tab-picker-trigger']");
    await expect(trigger).not.toHaveAttribute("data-view-id", SESSION);
    await center.getByText(".strideterm/handoffs/20260101-100000-abcdef").tap();
    await expect(trigger).toHaveAttribute("data-view-id", SESSION);
    assertNoErrors(page);
  });

  test("hands over from the Notification Center entry of the warning", async ({ page }) => {
    await start("usage-warning");
    await openApp(page, mock);
    await page.locator('[data-role="notification-bell"]:visible').tap();
    const center = page.locator(".notification-center");
    await expect(center).toContainText("Claude 5-hour limit 92% used");
    await center.getByRole("button", { name: "Hand over…" }).tap();
    const dialog = page.getByRole("dialog", { name: "Hand over to another agent" });
    await dialog.getByRole("radio", { name: "Only write the files" }).check();
    await dialog.getByRole("checkbox", { name: "Ask the agent for a summary first" }).uncheck();
    // A real tap: it fails if the panel covers the dialog.
    await dialog.getByRole("button", { name: "Hand over" }).tap();
    await expect.poll(() => mock.agentHandoffStarts.length).toBe(2);
    assertNoErrors(page);
  });

  test("keeps a dismissed warning hidden across a reload", async ({ page }) => {
    await start("usage-warning");
    await openApp(page, mock);
    await page.getByRole("button", { name: /^Dismiss: Claude/ }).tap();
    await expect(page.getByTestId("usage-limit-banner")).toHaveCount(0);
    await page.reload();
    await expect(page.locator("[data-role='mobile-tab-picker-trigger']")).toBeVisible();
    await expect(page.getByTestId("usage-limit-banner")).toHaveCount(0);
    assertNoErrors(page);
  });

  test("offers handoff when the phone rebuilt an idle tab for a running local Codex", async ({ page }) => {
    mock = await startMockServer({
      fixture: "multi-workspace",
      patchState(payload) {
        const session = payload.workspace.sessions.find((item: { sessionId: string }) => item.sessionId === SESSION);
        // The mobile viewer can open a different workspace than the desktop.
        // Its reconstructed session has no live process status on first visit.
        Object.assign(session, { command: "codex --yolo", title: "Codex", status: "idle" });
        for (const workspace of [payload.workspace.workspace, ...payload.appState.workspaces]) {
          if (workspace.id !== "ws-frontend") continue;
          const panel = workspace.panels.find((item: { id: string }) => item.id === "panel-claude");
          Object.assign(panel, { command: session.command, title: session.title });
        }
        payload.attention.sessions = {
          [SESSION]: { workspaceId: "ws-frontend", activity: "running", agentLike: true },
        };
        payload.attention.isolation = { [SESSION]: false };
      },
    });
    await openApp(page, mock);
    await page.locator("[data-role='mobile-tab-picker-trigger']").tap();
    await page.getByRole("button", { name: "Actions for Codex" }).tap();
    await page.getByRole("button", { name: "Hand over to another agent…" }).tap();
    await expect(page.getByRole("dialog", { name: "Hand over to another agent" })).toContainText("Codex · Frontend");
    assertNoErrors(page);
  });

  test("reports an exit and hides handoff even if the cached agent was running", async ({ page }) => {
    mock = await startMockServer({
      fixture: "multi-workspace",
      patchState(payload) {
        const session = payload.workspace.sessions.find((item: { sessionId: string }) => item.sessionId === SESSION);
        Object.assign(session, { status: "running", activity: "running" });
        payload.attention.processStatus = { [SESSION]: "exited" };
      },
    });
    await openApp(page, mock);
    await page.locator("[data-role='mobile-tab-picker-trigger']").tap();
    const row = page.locator(".mobile-tab-picker__row", { hasText: "Claude Code" });
    await expect(row.locator(".mobile-tab-picker__status")).toHaveText("exited");
    await row.getByRole("button", { name: "Actions for Claude Code" }).tap();
    await expect(page.getByRole("button", { name: /Add companion agent/ })).toBeVisible();
    await expect(page.getByRole("button", { name: "Hand over to another agent…" })).toHaveCount(0);
    assertNoErrors(page);
  });

  test("opens the handoff from the tab list", async ({ page }) => {
    await start("multi-workspace");
    await openApp(page, mock);
    await page.locator("[data-role='mobile-tab-picker-trigger']").tap();
    await page.getByRole("button", { name: "Actions for Claude Code" }).tap();
    await page.getByRole("button", { name: "Hand over to another agent…" }).tap();
    const dialog = page.getByRole("dialog", { name: "Hand over to another agent" });
    await expect(dialog).toContainText("Claude Code · ");
    await expectNoHorizontalOverflow(page, dialog);
    await expectTouchTarget(dialog.getByRole("button", { name: "Agent for the new tab" }));
    await dialog.getByRole("radio", { name: "Only write the files" }).check();
    await dialog.getByRole("button", { name: "Hand over" }).tap();
    await expect.poll(() => mock.agentHandoffStarts.length).toBe(1);
    assertNoErrors(page);
  });
});

test.describe("Desktop width", () => {
  test("opens the handoff from the tab menu", async ({ page }) => {
    await start("multi-workspace");
    await openApp(page, mock);
    await page.locator(".tab", { hasText: "Claude Code" }).click({ button: "right" });
    await page.getByRole("button", { name: "Hand over to another agent…" }).click();
    const dialog = page.getByRole("dialog", { name: "Hand over to another agent" });
    await dialog.getByRole("checkbox", { name: "Ask the agent for a summary first" }).uncheck();
    await dialog.getByRole("button", { name: "Hand over" }).click();
    await expect(dialog).toHaveCount(0);
    expect(mock.agentHandoffStarts[0]).toMatchObject({ sessionId: SESSION, mode: "snapshot" });
    assertNoErrors(page);
  });
});
