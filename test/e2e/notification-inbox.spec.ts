import { expect, test } from "@playwright/test";
import type { AttentionAlert } from "../../electron/shared/types/state.js";
import { startMockServer } from "../mock-server.js";
import { assertNoErrors, openApp } from "./helpers.js";

test.describe("Notification inbox", () => {
  let mock: Awaited<ReturnType<typeof startMockServer>>;

  test.beforeEach(async () => {
    mock = await startMockServer({
      fixture: "multi-workspace",
      patchState(payload) {
        const alerts = [
          {
            workspaceId: "ws-frontend",
            panelId: "panel-claude",
            title: "Claude Code",
            kind: "question",
            message: "AskUserQuestion",
          },
          { workspaceId: "ws-backend", panelId: "panel-shell-2", title: "Codex", kind: "waiting", message: "" },
        ];
        for (const alert of alerts) {
          const at = new Date(Date.now() - (alert.kind === "question" ? 7_200_000 : 3_600_000)).toISOString();
          const sessionId = `${alert.workspaceId}:${alert.panelId}`;
          payload.attention.byWorkspace[alert.workspaceId] = {
            count: 1,
            latestAt: at,
            alerts: [
              { ...alert, alertId: sessionId, sessionId, projectId: alert.workspaceId, at, tier: 1, urgency: "normal" },
            ],
          };
        }
      },
    });
  });

  test.afterEach(async ({ page }) => {
    await page.close();
    await mock.close();
  });

  for (const width of [1280, 390]) {
    test(`handles live requests alongside newer activity at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 840 });
      await page.addInitScript(() => {
        // History from a previous visit. The two outstanding requests arrive separately through the backend.
        if (localStorage.getItem("test-history-seeded")) return;
        localStorage.setItem("strideterm.notificationCenter.alertNotesVisible", "0");
        if (window.innerWidth > 1000) localStorage.setItem("strideterm-notif-dock-width", "500");
        const at = new Date().toISOString();
        const sessions = [
          {
            category: "mobile",
            kind: "info",
            title: "Phone connected",
            body: "Phone opened a session on this profile.",
          },
          {
            category: "review",
            kind: "review",
            title: "New commits on payments #42",
            body: "New commits were pushed.",
          },
          { category: "terminal", kind: "completed", title: "Task completed", body: "Tests finished successfully." },
        ].map((item, index) => ({
          id: `history-${index}`,
          workspaceId: "ws-frontend",
          workspaceName: "Frontend App",
          tabName: index === 2 ? "Tests" : "",
          viewId: index === 2 ? "ws-frontend:panel-dev" : "",
          state: "finished",
          tier: 2,
          urgency: "normal",
          category: item.category,
          meta: {
            profileId: "default",
            ...(index === 1 && { pullRequestTitle: "Add invoice export", draftState: "ready" }),
          },
          firstAt: at,
          latestAt: at,
          snoozedUntil: 0,
          events: [{ ...item, id: `event-${index}`, at, tier: 2, urgency: "normal" }],
        }));
        localStorage.setItem("strideterm-notifications-v2", JSON.stringify(sessions));
        localStorage.setItem("test-history-seeded", "1");
      });
      await openApp(page, mock);
      if (width === 1280) {
        await page.evaluate(() => {
          document.documentElement.dataset.theme = "light";
        });
      }
      const bell = page.locator('[data-role="notification-bell"]:visible');
      await expect(bell.locator(".notification-bell__badge")).toHaveText("2");
      await expect(page).toHaveTitle(/^\(2\) /);
      await bell.click();
      const center = page.locator(".notification-center");
      const rows = center.locator("[data-notification-session]:visible");
      await expect(rows).toHaveCount(2);
      await center.getByRole("button", { name: /show activity/i, expanded: false }).click();
      await expect(rows).toHaveCount(5);
      await expect(rows.nth(0)).toContainText("Frontend App");
      await expect(rows.nth(1)).toContainText("Backend API");
      await expect(rows.nth(2)).toContainText("Phone connected");
      await expect(center.getByText("New commits were pushed.", { exact: true })).toHaveCount(1);
      await expect(center).not.toContainText("AskUserQuestion");
      await expect.poll(() => center.evaluate((el) => el.getBoundingClientRect().right)).toBeLessThanOrEqual(width + 1);
      expect((await center.boundingBox())!.x).toBeGreaterThanOrEqual(0);
      expect(await center.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      if (width === 1280) {
        await center.locator(".notification-center__pin").click();
        await expect(center).toHaveClass(/notification-center--pinned/);
        await expect(bell.locator(".notification-bell__badge")).toHaveText("2");
        await expect.poll(() => center.evaluate((el) => el.clientWidth)).toBeGreaterThanOrEqual(490);
      }
      const dock = (await center.boundingBox())!;
      const firstRow = (await rows.first().boundingBox())!;
      const lastRow = (await rows.last().boundingBox())!;
      expect(firstRow.width).toBeGreaterThan(dock.width * 0.9);
      for (const action of await rows.first().getByRole("button").all()) {
        const bounds = (await action.boundingBox())!;
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(dock.x + dock.width);
      }
      await page.screenshot({
        path: testInfo.outputPath("notification-inbox.png"),
        animations: "disabled",
        clip: { ...dock, height: Math.min(dock.height, lastRow.y + lastRow.height - dock.y + 8) },
      });

      const disclosure = center.getByRole("button", { name: /activity/i, expanded: true });
      await disclosure.press("Enter");
      await expect(rows).toHaveCount(2);
      await center.getByRole("button", { name: /activity/i, expanded: false }).press("Space");
      await expect(rows).toHaveCount(5);
      await center.getByRole("button", { name: /Clear activity/i }).click();
      await expect(rows).toHaveCount(2);
      await rows
        .filter({ hasText: "Frontend App" })
        .getByRole("button", { name: "Snooze 10 min", exact: true })
        .click();
      await expect(rows).toHaveCount(1);
      const deferred = center.getByRole("button", { name: /show snoozed/i });
      await deferred.press("Space");
      const reminder = center.getByRole("region", { name: "Snoozed reminders" });
      await expect(reminder).toContainText("Frontend App");
      await expect(reminder.locator("time")).toHaveAttribute("datetime", /T/);
      await reminder.getByRole("button", { name: "Bring back" }).press("Enter");
      await expect(rows).toHaveCount(2);
      const needsYouCount = center.locator(".notification-inbox__section--attention .notification-center__title-badge");
      await expect(needsYouCount).toHaveText("2");
      await expect(rows.first()).toBeFocused();
      await page.keyboard.press("s");
      await expect(needsYouCount).toHaveText("1");
      if (width === 1280) await center.locator(".notification-center__pin").click();
      await page.reload();
      await expect(bell.locator(".notification-bell__badge")).toHaveText("1");
      await bell.click();
      await expect(rows).toHaveCount(1);
      await expect(center).not.toContainText("Phone connected");
      await center.focus();
      await center.press("Enter");
      await expect(center).toBeHidden();
      const terminal = page.locator('.terminal-host[data-session-id="ws-backend:panel-shell-2"]');
      await expect(terminal).toBeVisible();
      await expect(bell.locator(".notification-bell__badge")).toHaveText("1");
      await expect(page).toHaveTitle(/^\(1\) /);
      await terminal.locator(".xterm-helper-textarea").press("Enter");
      await expect(bell.locator(".notification-bell__badge")).toHaveText("");
      await expect(page).not.toHaveTitle(/^\(\d+\) /);
      assertNoErrors(page);
    });
  }

  test("keeps the completion check green when a result moves from review into Activity", async ({ page }, testInfo) => {
    const turn: AttentionAlert = {
      projectId: "ws-frontend",
      panelId: "panel-claude",
      sessionId: "ws-frontend:panel-claude",
      alertId: "agent-result",
      kind: "completed",
      title: "Claude Code",
      detail: "hook:Stop",
      urgency: "normal",
      tier: 1,
      exitCode: null,
      at: new Date().toISOString(),
    };
    mock.publishAttention("ws-frontend", [turn]);
    mock.publishAttention("ws-backend", [
      {
        ...turn,
        projectId: "ws-backend",
        panelId: "panel-shell-2",
        sessionId: "ws-backend:panel-shell-2",
        alertId: "previous-result",
        title: "Codex",
        at: new Date(Date.now() - 300_000).toISOString(),
      },
    ]);
    await page.addInitScript(() => {
      localStorage.setItem("strideterm.notificationCenter.alertNotesVisible", "0");
    });
    await openApp(page, mock);
    const bell = page.locator('[data-role="notification-bell"]:visible');
    await expect(bell.locator(".notification-bell__badge")).toHaveText("2");
    await bell.click();
    const center = page.locator(".notification-center");
    const results = center.getByRole("region", { name: "Results to review" });
    await results
      .locator(".notification-item")
      .filter({ hasText: "Backend API" })
      .getByRole("button", { name: "Mark reviewed" })
      .click();
    const check = center
      .locator(".notification-item")
      .filter({ hasText: "Frontend App" })
      .getByRole("img", { name: "Agent turn completed" });
    const count = center.locator(".notification-inbox__section--review .notification-inbox__count");
    await expect(count).toHaveText("1");
    await expect(center.locator(".notification-inbox__section--attention .notification-inbox__count")).toHaveText("0");
    const activity = center.getByRole("button", { name: /^(Show|Hide) activity$/ });
    const chevron = activity.locator("svg");
    await expect(chevron).toHaveCSS("transform", "none");
    await activity.click();
    await page.mouse.move(0, 0);
    await expect(chevron).toHaveCSS("transform", "matrix(0, 1, -1, 0, 0, 0)");
    for (const theme of ["dark", "light"]) {
      const colors = await page.evaluate((theme) => {
        const root = document.documentElement;
        root.dataset.palette = "autumn";
        root.dataset.theme = theme;
        const probe = document.createElement("span");
        probe.style.cssText = "color:var(--success-fg);background:var(--danger-fg)";
        root.append(probe);
        const { color: success, backgroundColor: danger } = getComputedStyle(probe);
        probe.remove();
        return { success, danger };
      }, theme);
      await expect(check).toHaveCSS("color", colors.success);
      await expect(count).toHaveCSS("background-color", colors.danger);
      await center.locator(".notification-center__list").screenshot({
        path: testInfo.outputPath(`completion-${theme}.png`),
        animations: "disabled",
      });
    }
    const green = await check.evaluate((icon) => getComputedStyle(icon).color);
    await results.getByRole("button", { name: "Mark reviewed" }).click();
    await expect(count).toHaveCount(0);
    await expect(check).toHaveCSS("color", green);
    await expect(check).toBeVisible();
    assertNoErrors(page);
  });

  test("returns after an hour to one decision and two results across ten terminals", async ({ page }, testInfo) => {
    const live = await startMockServer({
      fixture: "multi-workspace",
      patchState(payload) {
        payload.attention.byWorkspace = {};
        payload.appState.settings.notifications = {
          ...payload.appState.settings.notifications,
          agentsOnly: false,
          notifyOnActivity: false,
        };
        const workspaces = payload.appState.workspaces;
        const template = workspaces[0].panels[1];
        workspaces.push({
          ...workspaces[0],
          name: "Docs",
          id: "ws-docs",
          cwd: "/home/user/docs",
          activePanelId: "panel-docs",
          panels: [
            { ...template, id: "panel-docs", title: "Codex", command: "codex" },
            { ...template, id: "panel-docs2" },
          ],
        });
        workspaces[1].panels.push({ ...template, id: "panel-api" });
        workspaces[2].panels.push({ ...template, id: "panel-infra", title: "Codex", command: "codex" });
        payload.appState.profiles[0].workspaceIds = workspaces.map((ws: { id: string }) => ws.id);
      },
    });
    try {
      const start = Date.now();
      await page.setViewportSize({ width: 1366, height: 768 });
      await page.clock.setFixedTime(new Date(start));
      await page.addInitScript(() => {
        document.hasFocus = () => false;
        localStorage.setItem("strideterm.notificationCenter.alertNotesVisible", "0");
      });
      await openApp(page, live);
      const bell = page.locator('[data-role="notification-bell"]:visible');
      const badge = bell.locator(".notification-bell__badge");
      await expect(bell).toBeVisible();
      function makeAlert(
        projectId: string,
        panelId: string,
        title: string,
        kind: AttentionAlert["kind"],
        detail: string,
        minute: number,
        extra: Partial<AttentionAlert> = {},
      ) {
        const sessionId = `${projectId}:${panelId}`;
        const at = new Date(start + minute * 60_000);
        return {
          projectId,
          panelId,
          sessionId,
          title,
          kind,
          detail,
          at: at.toISOString(),
          tier: 1,
          urgency: "normal",
          alertId: sessionId + "-" + minute,
          exitCode: null,
          ...extra,
        } satisfies AttentionAlert;
      }
      const question = makeAlert(
        "ws-backend",
        "panel-api",
        "Claude Code",
        "question",
        "hook:Notification:agent_needs_input",
        5,
        { message: "Which test suite should run?" },
      );
      const result = makeAlert("ws-docs", "panel-docs", "Codex", "completed", "hook:Stop", 16);
      const idle = makeAlert(
        "ws-frontend",
        "panel-claude",
        "Claude Code",
        "waiting",
        "hook:Notification:idle_prompt",
        21,
      );
      const prompt = makeAlert("ws-infra", "panel-shell-3", "Shell", "waiting", "prompt-returned", 34, { tier: 3 });
      const exit = makeAlert("ws-backend", "panel-tests", "Tests", "completed", "process-exit", 43, { exitCode: 1 });
      for (const alert of [question, result, idle, prompt, exit]) {
        await page.clock.setFixedTime(new Date(alert.at));
        live.publishAttention(alert.projectId, alert === exit ? [question, exit] : [alert]);
      }
      await page.clock.setFixedTime(new Date(start + 3_600_000));
      await page.evaluate(() => {
        document.hasFocus = () => true;
        window.dispatchEvent(new Event("focus"));
      });
      await expect(badge).toHaveText("3");
      await bell.click();
      const center = page.locator(".notification-center");
      const requests = center.locator(".notification-inbox__section--attention .notification-item");
      const results = center.getByRole("region", { name: "Results to review" });
      const resultRows = results.locator(".notification-item");
      await expect(requests).toHaveCount(1);
      await expect(requests.first()).toContainText("Which test suite should run?");
      await expect(resultRows).toHaveCount(2);
      await expect(resultRows.filter({ hasText: "Tests" })).toContainText(/exit.*1/i);
      await expect(resultRows.filter({ hasText: "Docs" })).toBeVisible();
      await expect(center.getByRole("button", { name: /show activity/i, expanded: false })).toBeVisible();
      await expect
        .poll(() => center.evaluate((el) => Math.round(el.getBoundingClientRect().right)))
        .toBeLessThanOrEqual(1366);
      const panel = (await center.boundingBox())!;
      const history = (await center.locator(".notification-inbox__section--activity").boundingBox())!;
      await page.screenshot({
        path: testInfo.outputPath("return-after-hour.png"),
        animations: "disabled",
        clip: { ...panel, height: history.y + history.height - panel.y + 4 },
      });
      await center.getByTestId("notification-next").click();
      await expect(resultRows.first()).toBeFocused();
      await expect(badge).toHaveText("3");
      await center.getByRole("button", { name: /clear activity/i }).click();
      await expect(resultRows).toHaveCount(2);
      await requests.getByRole("button", { name: "Open terminal" }).click();
      const terminal = page.locator('.terminal-host[data-session-id="ws-backend:panel-api"]');
      await expect(terminal).toBeVisible();
      await terminal.locator(".xterm-helper-textarea").press("ArrowDown");
      await expect.poll(() => live.terminalInputs.length).toBeGreaterThan(0);
      await expect(badge).toHaveText("3");
      live.publishAttention("ws-backend", [exit]);
      await expect(badge).toHaveText("2");
      await bell.click();
      await expect(requests).toHaveCount(0);
      await expect(resultRows).toHaveCount(2);
      await bell.click();
      // Visit Tests directly, without opening its notification.
      const testsTab = page.locator('.tab[data-view-id="ws-backend:panel-tests"]:visible');
      await expect(testsTab.locator(".tab__attention")).toBeVisible();
      await testsTab.click();
      await expect(testsTab.locator(".tab__attention")).toBeHidden();
      await expect(badge).toHaveText("1");
      await expect(page.locator('.terminal-host[data-session-id="ws-backend:panel-tests"]')).toBeVisible();
      await bell.click();
      await expect(resultRows).toHaveCount(1);
      await expect(resultRows).toContainText("Docs");
      await page.reload();
      await expect(bell.locator(".notification-bell__badge")).toHaveText("1");
      await bell.click();
      await expect(resultRows).toHaveCount(1);
      await expect(resultRows).toContainText("Docs");
      await resultRows.getByTestId("notification-open-result").click();
      await expect(page.locator('.terminal-host[data-session-id="ws-docs:panel-docs"]')).toBeVisible();
      await expect(center).toBeHidden();
      await expect(badge).toHaveText("");
      await bell.click();
      await expect(results).toBeHidden();
      await expect(badge).toHaveText("");
      await center.getByRole("button", { name: /clear activity/i }).click();
      await page.reload();
      await expect(bell).toBeVisible();
      await bell.click();
      await expect(center).toContainText("Nothing needs your attention.");
      await expect(results).toBeHidden();
      await expect(badge).toHaveText("");
      assertNoErrors(page);
    } finally {
      await page.close();
      await live.close();
    }
  });

  for (const route of ["sidebar", "keyboard"]) {
    test(`opens only the active terminal result when selecting a workspace via ${route}`, async ({ page }) => {
      const live = await startMockServer({
        fixture: "multi-workspace",
        patchState(payload) {
          const ws = payload.appState.workspaces.find((item: { id: string }) => item.id === "ws-backend")!;
          ws.activePanelId = "panel-shell-2";
          ws.activeViewId = "ws-backend:panel-shell-2";
          payload.attention.byWorkspace = {};
        },
      });
      try {
        await page.setViewportSize({ width: 1366, height: 768 });
        await openApp(page, live);
        const bell = page.locator('[data-role="notification-bell"]:visible');
        await expect(bell).toBeVisible();
        const alerts: AttentionAlert[] = ["panel-shell-2", "panel-tests"].map((id) => ({
          projectId: "ws-backend",
          sessionId: `ws-backend:${id}`,
          panelId: id,
          alertId: `result-${id}`,
          title: id === "panel-tests" ? "Tests" : "Shell",
          kind: "completed",
          detail: "hook:Stop",
          urgency: "normal",
          tier: 1,
          exitCode: 0,
          at: new Date().toISOString(),
        }));
        live.publishAttention("ws-backend", alerts);
        await expect(bell.locator(".notification-bell__badge")).toHaveText("2");
        const card = page.locator('[data-role="workspace-list"] > [data-workspace-id="ws-backend"]');
        await expect(card.locator(".workspace-card__attention-count")).toHaveText("2");
        if (route === "keyboard") await page.keyboard.press("Control+2");
        else await card.click();
        await expect(card.locator(".workspace-card__attention-count")).toHaveText("1");
        await expect(bell.locator(".notification-bell__badge")).toHaveText("1");
        await expect(page.locator('.terminal-host[data-session-id="ws-backend:panel-shell-2"]')).toBeVisible();
        await bell.click();
        const rows = page.getByRole("region", { name: "Results to review" }).locator(".notification-item");
        await expect(rows).toHaveCount(1);
        await expect(rows).toContainText("Tests");
        assertNoErrors(page);
      } finally {
        await page.close();
        await live.close();
      }
    });
  }

  test("keeps keyboard selection in view and applies shortcuts to the focused request", async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 600 });
    await page.addInitScript(() => {
      localStorage.setItem("strideterm.notificationCenter.alertNotesVisible", "0");
      const at = new Date().toISOString();
      const sessions = Array.from({ length: 24 }, (_, i) => ({
        id: `run-${i}`,
        workspaceId: "ws-frontend",
        workspaceName: "Frontend App",
        viewId: "",
        tabName: "",
        category: "mobile",
        state: "finished",
        urgency: "normal",
        tier: 2,
        firstAt: at,
        latestAt: at,
        meta: { profileId: "default" },
        snoozedUntil: 0,
        events: [
          {
            id: `event-${i}`,
            title: `Run ${i} completed`,
            body: "",
            kind: "completed",
            at,
            tier: 2,
            urgency: "normal",
          },
        ],
      }));
      localStorage.setItem("strideterm-notifications-v2", JSON.stringify(sessions));
    });
    await openApp(page, mock);
    const bell = page.locator('[data-role="notification-bell"]:visible');
    await bell.press("Enter");
    const center = page.getByRole("complementary", { name: "Notifications" });
    await center.getByRole("button", { name: /show activity/i, expanded: false }).click();
    await center.getByRole("button", { name: /Show all 24 activity items/ }).click();
    const rows = center.locator(".notification-item");
    await expect(rows).toHaveCount(26);
    await center.focus();
    await page.keyboard.press("End");
    await expect(rows.last()).toBeFocused();
    await expect(rows.last()).toBeInViewport({ ratio: 0.9 });
    await page.keyboard.press("ArrowUp");
    await expect(rows.nth(24)).toBeFocused();
    await page.keyboard.press("Home");
    await expect(rows.first()).toBeFocused();
    await expect(rows.first()).toBeInViewport({ ratio: 0.9 });
    const second = rows.nth(1).getByRole("button", { name: "Open terminal" });
    await second.focus();
    await page.keyboard.press("s");
    await expect(center.locator(".notification-inbox__section--attention .notification-item")).toHaveCount(1);
    await expect(rows.first()).toContainText("Frontend App");
    await expect(rows.first()).toBeFocused();
    await center.getByRole("button", { name: /hide activity/i }).press("d");
    await expect(rows.first()).toContainText("Answer a question");
    await page.keyboard.press("Escape");
    await expect(center).toBeHidden();
    await expect(bell).toBeFocused();
    assertNoErrors(page);
  });

  test.describe("touchscreen", () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

    for (const lifecycle of ["browser", "native"]) {
      test(`restores a phone inbox without replaying popups and alerts for new results (${lifecycle})`, async ({
        page,
      }) => {
        const start = Date.now();
        await page.clock.setFixedTime(new Date(start));
        if (lifecycle === "native")
          await page.addInitScript(() => {
            Object.defineProperty(window, "StridetermHost", { value: { postMessage() {} } });
          });
        await openApp(page, mock);
        const badge = page.locator('[data-role="notification-bell"]:visible .notification-bell__badge');
        const toast = page.locator(".notification-toast");
        await expect(badge).toHaveText("2");
        await expect(toast).toBeHidden();
        const result = {
          projectId: "ws-backend",
          panelId: "panel-shell-2",
          sessionId: "ws-backend:panel-shell-2",
          alertId: "phone-live",
          kind: "completed",
          title: "Codex",
          tier: 1,
          urgency: "normal",
          exitCode: 0,
          detail: "hook:Stop",
          at: new Date(start + 3000).toISOString(),
        } satisfies AttentionAlert;
        await page.clock.setFixedTime(new Date(result.at));
        mock.publishAttention(result.projectId, [result]);
        await expect(toast.getByRole("button", { name: "Open result" })).toBeVisible();
        const setHidden = (hidden: boolean) =>
          page.evaluate(
            ({ value, lifecycle }) => {
              if (lifecycle === "native") {
                window.dispatchEvent(
                  new CustomEvent("strideterm:host-visibility", { detail: { visible: !value, handled: false } }),
                );
                return;
              }
              Object.defineProperty(document, "hidden", { configurable: true, value });
              document.dispatchEvent(new Event("visibilitychange"));
            },
            { value: hidden, lifecycle },
          );
        await setHidden(true);
        await expect(toast).toBeHidden();
        await page.clock.setFixedTime(new Date(start + 60_000));
        mock.publishAttention(result.projectId, [
          { ...result, alertId: "phone-hidden", at: new Date(start + 59_000).toISOString() },
        ]);
        await expect
          .poll(() => page.evaluate(() => localStorage.getItem("strideterm-notifications-v2")))
          .toContain("phone-hidden");
        await expect(toast).toBeHidden();
        await setHidden(false);
        await expect(toast).toBeHidden();
        mock.publishAttention(result.projectId, [
          { ...result, alertId: "phone-asleep", at: new Date(start + 59_500).toISOString() },
        ]);
        await expect
          .poll(() => page.evaluate(() => localStorage.getItem("strideterm-notifications-v2")))
          .toContain("phone-asleep");
        await expect(toast).toBeHidden();
        await expect(badge).toHaveText("2");
        await page.clock.setFixedTime(new Date(start + 120_000));
        mock.publishAttention(result.projectId, [
          { ...result, alertId: "phone-delayed", at: new Date(start + 65_000).toISOString() },
        ]);
        await expect
          .poll(() => page.evaluate(() => localStorage.getItem("strideterm-notifications-v2")))
          .toContain("phone-delayed");
        await expect(toast).toBeHidden();
        mock.publishAttention(result.projectId, [
          { ...result, alertId: "phone-awake", at: new Date(start + 120_000).toISOString() },
        ]);
        await expect(toast.getByRole("button", { name: "Open result" })).toBeVisible();
        assertNoErrors(page);
      });
    }

    test("opens and leaves Alerts after rotating a phone with a saved desktop dock", async ({ page }) => {
      await page.addInitScript(() => {
        localStorage.setItem("strideterm-notifications-pinned", "1");
        localStorage.setItem("strideterm.notificationCenter.alertNotesVisible", "1");
        localStorage.setItem("strideterm.notificationCenter.alertNotesHeight", "900");
      });
      await openApp(page, mock);
      const bell = page.locator('[data-role="notification-bell"]:visible');
      await bell.tap();
      const center = page.getByRole("complementary", { name: "Notifications" });
      const question = center.getByRole("group", { name: /Answer a question/ });
      await expect(question).toBeVisible();
      await page.setViewportSize({ width: 844, height: 390 });
      await expect(center).toBeVisible();
      const action = question.getByRole("button", { name: "Open terminal" });
      await action.tap();
      await expect(center).toBeHidden();
      await expect(page.locator('.terminal-host[data-session-id="ws-frontend:panel-claude"]')).toBeVisible();
      await expect(bell.locator(".notification-bell__badge")).toHaveText("2");
      assertNoErrors(page);
    });

    test("reviews an old result on mobile without clearing the terminal's newer idle signal", async ({ page }) => {
      const turn: AttentionAlert = {
        projectId: "ws-frontend",
        panelId: "panel-claude",
        sessionId: "ws-frontend:panel-claude",
        alertId: "previous-turn",
        kind: "completed",
        title: "Claude Code",
        detail: "hook:Stop",
        urgency: "normal",
        tier: 1,
        exitCode: null,
        at: new Date(Date.now() - 22 * 3_600_000).toISOString(),
      };
      mock.publishAttention("ws-backend", []);
      mock.publishAttention(turn.projectId, [turn]);
      await openApp(page, mock);
      const bell = page.locator('[data-role="notification-bell"]:visible');
      const badge = bell.locator(".notification-bell__badge");
      await expect(badge).toHaveText("1");
      const idle = { ...turn, alertId: "idle", kind: "waiting", detail: "idle_prompt", at: new Date().toISOString() };
      mock.publishAttention(turn.projectId, [idle]);
      await page.reload();
      await bell.tap();
      const results = page.getByRole("region", { name: "Results to review" });
      const mark = results.getByRole("button", { name: "Mark reviewed" });
      await expect(mark.getByText("Mark reviewed")).toBeVisible();
      const response = page.waitForResponse((res) => res.url().includes("/api/attention/clear-session"));
      expect((await mark.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await mark.tap();
      const cleared = await response;
      expect(cleared.request().postDataJSON()).toMatchObject({
        sessionId: turn.sessionId,
        expectedAlertId: turn.alertId,
      });
      expect((await cleared.json()).attention.byWorkspace[turn.projectId].alerts).toMatchObject([{ alertId: "idle" }]);
      await expect(results).toHaveCount(0);
      await expect(badge).toHaveText("");
      await page.reload();
      await expect(badge).toHaveText("");
      await bell.tap();
      await expect(results).toHaveCount(0);
      assertNoErrors(page);
    });

    test("can snooze and restore a request by touch", async ({ page }) => {
      await openApp(page, mock);
      await page.locator('[data-role="notification-bell"]:visible').tap();
      const center = page.getByRole("complementary", { name: "Notifications" });
      const snooze = center
        .getByRole("group", { name: /Answer a question/ })
        .getByRole("button", { name: "Snooze 10 min" });
      expect((await snooze.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await snooze.tap();
      await center.getByRole("button", { name: /show snoozed/i }).tap();
      const restore = center.getByRole("button", { name: "Bring back" });
      expect((await restore.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await restore.tap();
      await expect(snooze).toBeVisible();

      const options = center
        .getByRole("group", { name: /Answer a question/ })
        .getByRole("button", { name: "More snooze options" });
      const bounds = (await options.boundingBox())!;
      expect(Math.min(bounds.width, bounds.height)).toBeGreaterThanOrEqual(44);
      await options.tap();
      await page.getByRole("option", { name: "Snooze 60 min" }).tap();
      await center.getByRole("button", { name: /show snoozed/i }).tap();
      await expect(restore).toBeVisible();
      assertNoErrors(page);
    });

    test("keeps a long question usable in landscape and clears the popup once Alerts is open", async ({ page }) => {
      await page.setViewportSize({ width: 844, height: 390 });
      await page.addInitScript(() => localStorage.setItem("strideterm.notificationCenter.alertNotesVisible", "0"));
      const start = Date.now();
      await page.clock.setFixedTime(new Date(start));
      await openApp(page, mock);
      const bell = page.locator('[data-role="notification-bell"]:visible');
      await expect(bell.locator(".notification-bell__badge")).toHaveText("2");
      await page.clock.setFixedTime(new Date(start + 60_000));
      mock.publishAttention("ws-frontend", [
        {
          projectId: "ws-frontend",
          panelId: "panel-claude",
          sessionId: "ws-frontend:panel-claude",
          alertId: "long-landscape-question",
          exitCode: null,
          detail: "",
          kind: "question",
          message:
            "Which suites should run?\n" +
            "Integration, contracts and migration verification.\n".repeat(34) +
            "The database migration needs a clean snapshot.",
          title: "Agent",
          at: new Date(start + 60_000).toISOString(),
          tier: 1,
          urgency: "normal",
        },
      ]);
      const toast = page.locator(".notification-toast");
      await expect(toast).toBeVisible();
      await expect(toast).toBeInViewport({ ratio: 0.99 });
      await expect(toast.getByRole("button", { name: "Open terminal" })).toBeInViewport({ ratio: 0.99 });
      const close = toast.locator(".notification-toast__close");
      expect((await close.boundingBox())!.width).toBeGreaterThanOrEqual(44);
      await bell.tap();
      await expect(toast).toBeHidden();
      const row = page.getByRole("group", { name: /Answer a question/ });
      await expect(row).toContainText("Which suites should run?");
      await expect(row.getByRole("button", { name: "Open terminal" })).toBeVisible();
      await row.getByText("Full prompt", { exact: true }).tap();
      await expect(row.locator("details[open] p")).toContainText("The database migration needs a clean snapshot.");
      await expect(row.getByRole("button", { name: "Open terminal" })).toBeVisible();
      assertNoErrors(page);
    });
  });

  test("opens a failed automation for investigation and clears the reminder when its next run passes", async ({
    page,
  }) => {
    const live = await startMockServer({
      fixture: "multi-workspace",
      patchState(payload) {
        payload.attention.byWorkspace = {};
        const workspace = payload.appState.workspaces.find((item: { id: string }) => item.id === "ws-backend");
        workspace.kind = "automation";
        workspace.panels[0].command = "__automation-dashboard__";
      },
    });
    try {
      await openApp(page, live);
      const bell = page.locator('[data-role="notification-bell"]:visible');
      await expect(bell).toBeVisible();
      const run = { workspaceId: "ws-backend", profileId: "default", runId: "d9ba4792-437d-4c62-82b5-911fa3810193" };
      live.publishAutomationResult({ ...run, state: "failed", reason: "Release verification failed" });
      await expect(bell.locator(".notification-bell__badge")).toHaveText("1");
      await bell.click();
      const center = page.getByRole("complementary", { name: "Notifications" });
      await expect(center).toContainText("Release verification failed");
      await center.getByRole("button", { name: "Snooze 10 min" }).click();
      await expect(bell.locator(".notification-bell__badge")).toHaveText("");
      await center.getByRole("button", { name: /show snoozed/i }).click();
      await center.getByRole("button", { name: "Bring back" }).click();
      await expect(bell.locator(".notification-bell__badge")).toHaveText("1");
      await center.getByRole("button", { name: "Open automation" }).click();
      await expect(page.getByTestId("automation-dashboard")).toBeVisible();
      await expect(bell.locator(".notification-bell__badge")).toHaveText("1");
      live.publishAutomationResult({
        ...run,
        runId: "c770ac3d-de3c-491e-9af0-ad7db3753a26",
        state: "succeeded",
        resultExcerpt: "Release verified",
      });
      await expect(bell.locator(".notification-bell__badge")).toHaveText("");
      await bell.click();
      await expect(center).toContainText("Nothing needs your attention.");
      await center.getByRole("button", { name: /show activity/i }).click();
      await expect(center).toContainText("Release verified");
      await expect(center.getByRole("img", { name: "Automation succeeded" })).toBeVisible();
      assertNoErrors(page);
    } finally {
      await page.close();
      await live.close();
    }
  });

  for (const delivery of ["toast", "browser"]) {
    const includeActivity = delivery === "toast";
    test(`delivers a live completion and a subsequent question (${delivery})`, async ({ page }, testInfo) => {
      const live = await startMockServer({
        fixture: "multi-workspace",
        patchState(payload) {
          payload.attention.byWorkspace = {};
          payload.appState.settings.notifications = {
            ...payload.appState.settings.notifications,
            notifyOnActivity: includeActivity,
          };
        },
      });
      try {
        const start = Date.now();
        await page.addInitScript(() => {
          document.hasFocus = () => false;
          class BrowserNotice {
            static permission = "granted";
            onclick: (() => void) | null = null;
            constructor(title: string, options: NotificationOptions) {
              sessionStorage.setItem("test-system-notice", JSON.stringify({ title, body: options.body }));
              window.addEventListener(`test:open-notice:${options.tag}`, () => this.onclick?.(), { once: true });
            }
            close() {
              sessionStorage.removeItem("test-system-notice");
            }
          }
          Object.defineProperty(window, "Notification", { value: BrowserNotice, configurable: true });
        });
        await page.clock.setFixedTime(new Date(start));
        await openApp(page, live);
        const bell = page.locator('[data-role="notification-bell"]:visible');
        await expect(bell).toBeVisible();
        await page.clock.setFixedTime(new Date(start + 60_000));
        const result: AttentionAlert = {
          projectId: "ws-backend",
          panelId: "panel-shell-2",
          sessionId: "ws-backend:panel-shell-2",
          alertId: "live-result",
          kind: "completed",
          title: "Agent",
          tier: 1,
          urgency: "normal",
          exitCode: 0,
          detail: "hook:Stop",
          at: new Date(start + 60_000).toISOString(),
        };
        live.publishAttention(result.projectId, [result]);
        await expect
          .poll(() => page.evaluate(() => localStorage.getItem("strideterm-notifications-v2")))
          .toContain(result.alertId);
        const toast = page.locator(".notification-toast");
        const badge = bell.locator(".notification-bell__badge");
        await expect(badge).toHaveText("1");
        await expect(toast).toBeVisible();
        if (delivery === "toast") {
          await toast.getByRole("button", { name: "Open result" }).click();
        } else {
          await expect.poll(() => page.evaluate(() => sessionStorage.getItem("test-system-notice"))).toBeTruthy();
          await page.evaluate(() => window.dispatchEvent(new Event("test:open-notice:live-result")));
        }
        const output = page.locator('.terminal-host[data-session-id="ws-backend:panel-shell-2"]');
        await expect(output).toBeVisible();
        await expect(badge).toHaveText("");
        await expect(toast).toBeHidden();
        // A new completion in an already visible pane needs its own visit.
        live.publishAttention(result.projectId, [
          { ...result, alertId: "next-result", at: new Date(start + 60_100).toISOString() },
        ]);
        await expect(badge).toHaveText("1");
        await output.click({ position: { x: 15, y: 30 } });
        await expect(badge).toHaveText("");
        live.publishAttention(result.projectId, [
          {
            ...result,
            kind: "question",
            detail: "hook:Notification:agent_needs_input",
            alertId: "live-question",
            message: "Which test suite should run?",
            exitCode: null,
          },
        ]);
        await expect(toast).toContainText("Which test suite should run?");
        await expect(toast.locator(".notification-toast__title")).toHaveText("Which test suite should run?");
        await expect(toast).toContainText("Backend API");
        if (delivery === "toast") {
          await toast.screenshot({ path: testInfo.outputPath("notification-question.png"), animations: "disabled" });
          await toast.getByRole("button", { name: "Open terminal" }).click();
        } else {
          await expect
            .poll(() => page.evaluate(() => sessionStorage.getItem("test-system-notice")))
            .toContain("Which test suite should run?");
          live.publishAttention(result.projectId, [
            {
              ...result,
              kind: "question",
              detail: "hook:Notification:agent_needs_input",
              alertId: "followup-question",
              message: "Include the integration tests?",
              exitCode: null,
              at: new Date(start + 61_000).toISOString(),
            },
          ]);
          await expect(toast.locator(".notification-toast__title")).toHaveText("Include the integration tests?");
          await page.evaluate(() => window.dispatchEvent(new Event("test:open-notice:live-question")));
          await expect(page.locator(".notification-center .notification-item--selected")).toContainText(
            "Include the integration tests?",
          );
          await page.evaluate(() => window.dispatchEvent(new Event("test:open-notice:followup-question")));
        }
        const terminal = page.locator('.terminal-host[data-session-id="ws-backend:panel-shell-2"]');
        await expect(terminal).toBeVisible();
        await expect(page.locator(".notification-center")).toBeHidden();
        await expect(bell.locator(".notification-bell__badge")).toHaveText("1");
        await terminal.locator(".xterm-helper-textarea").press("ArrowDown");
        await expect(bell.locator(".notification-bell__badge")).toHaveText("1");
        live.publishAttention(result.projectId, []);
        await expect(bell.locator(".notification-bell__badge")).toHaveText("");
        assertNoErrors(page);
      } finally {
        await page.close();
        await live.close();
      }
    });
  }
});
