import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { assertNoErrors, openApp } from "./helpers.js";

for (const width of [1280, 390]) {
  test(`OSC 7501 updates a remote tab without ringing the bell at ${width}px`, async ({ page }) => {
    const workspaceId = "ws-frontend";
    const panelId = "panel-shell";
    const sessionId = workspaceId + ":" + panelId;
    const signal = {
      sessionId,
      workspaceId,
      panelId,
      programStatus: "working",
      activity: "idle",
      agentLike: false,
      hasUserInput: false,
    };
    const mock = await startMockServer({
      fixture: "multi-workspace",
      patchState(payload) {
        payload.attention.byWorkspace = {};
        payload.attention.sessions = { [sessionId]: signal };
      },
    });
    try {
      await page.setViewportSize({ width, height: 840 });
      await openApp(page, mock);
      const phone = width < 600;
      const label = page.locator(
        phone ? ".mobile-tab-picker__trigger-status" : `.tab[data-view-id="${sessionId}"] .tab__status-text`,
      );
      await expect(label).toBeVisible();
      await expect(label).toHaveText("Working");
      const badge = page.locator('[data-role="notification-bell"]:visible .notification-bell__badge');
      await expect(badge).toHaveText("");
      for (const [status, display] of [
        ["permission", "Permission"],
        ["auth", "Sign in"],
        ["question", "Question"],
        ["working", "Working"],
        ["error", "Error"],
      ]) {
        signal.programStatus = status;
        mock.publishAttention(workspaceId, []);
        await expect(label).toHaveText(display);
        await expect(badge).toHaveText("");
        if (status === "permission") {
          if (phone) {
            await page.locator(".mobile-tab-picker__trigger").click();
            await expect(page.locator(".mobile-tab-picker__status").filter({ hasText: display })).toBeVisible();
            await page.locator(".mobile-tab-picker__backdrop").click();
          } else {
            await expect(page.locator('.workspace-card__status-dot[title="Permission needed"]')).toBeVisible();
          }
        }
      }
      signal.programStatus = "idle";
      mock.publishAttention(workspaceId, []);
      await expect(label).toHaveText("");
      await expect(badge).toHaveText("");
      if (phone) {
        Object.assign(signal, { alertKind: "question", programStatus: "working" });
        mock.publishAttention(workspaceId, []);
        await expect(label).toHaveText("Question");
        signal.programStatus = "done";
        mock.publishAttention(workspaceId, []);
        await expect(label).toHaveText("Question");
        Object.assign(signal, { alertKind: null, programStatus: "working" });
        mock.publishAttention(workspaceId, []);
        await expect(label).toHaveText("Working");
      }
      assertNoErrors(page);
    } finally {
      await page.close();
      await mock.close();
    }
  });
}

test("desktop and mobile reconnects only answer the live query following a replay", async ({ page, browser }) => {
  const sessionId = "ws-frontend:panel-shell";
  const mock = await startMockServer({
    fixture: "multi-workspace",
    patchState(payload) {
      const at = new Date(Date.now() - 10_000).toISOString();
      payload.attention.byWorkspace = {
        "ws-frontend": {
          count: 1,
          latestAt: at,
          alerts: [
            {
              sessionId,
              alertId: "before-reconnect",
              projectId: "ws-frontend",
              panelId: "panel-shell",
              title: "Agent",
              kind: "completed",
              detail: "hook:Stop",
              tier: 1,
              urgency: "normal",
              exitCode: 0,
              at,
            },
          ],
        },
      };
    },
    terminalReplay: {
      [sessionId]:
        "\x1b[3;4H\x1b[6n\x1b[?1;1S\x1b[?2;1S\x1b]7501;?\x1b\\" +
        "\x1b]4;1;?\x07\x1b[?996n\x1b[?u\x1b[>q\x1b_Ga=q,i=42,s=1,v=1;AAAA\x1b\\",
    },
    terminalOutput: { [sessionId]: "\x1b[4;5H\x1b[6n" },
  });
  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    for (const [client, reload] of [
      [page, false],
      [mobile, false],
      [mobile, true],
    ] as const) {
      mock.terminalInputs.length = 0;
      if (reload) {
        await client.setViewportSize({ width: 844, height: 390 });
        await client.reload();
      } else await openApp(client, mock);
      // The final cursor report proves both writes have been parsed.
      await expect
        .poll(() => mock.terminalInputs.filter((input) => input.sessionId === sessionId))
        .toEqual([{ sessionId, data: "\x1b[4;5R", replyToSeq: 2 }]);
      for (const viewer of new Set([page, client])) {
        await expect(viewer.locator('[data-role="notification-bell"]:visible .notification-bell__badge')).toHaveText(
          "1",
        );
        await expect
          .poll(() => viewer.evaluate(() => localStorage.getItem("strideterm-notifications-v2")))
          .toContain("before-reconnect");
      }
      assertNoErrors(client);
    }
  } finally {
    await mobile.close();
    await page.close();
    await mock.close();
  }
});

test("live capability probes keep legacy keyboard input and only answer the cursor query", async ({ page }) => {
  const sessionId = "ws-frontend:panel-shell";
  const mock = await startMockServer({ fixture: "multi-workspace" });
  try {
    await openApp(page, mock);
    await page.locator('.terminal-host[data-session-id="ws-frontend:panel-shell"] .xterm-helper-textarea').focus();
    // Try theme reporting, Kitty keyboard, Win32 input mode and a Kitty graphics query.
    // The final cursor report is a barrier for the preceding mode changes.
    mock.sendTerminalData(
      sessionId,
      "\x1b[?996n\x1b[?2031h\x1b[?u\x1b[>1u\x1b[?9001h\x1b_Ga=q,i=42,s=1,v=1;AAAA\x1b\\\x1b[4;5H\x1b[6n",
    );
    const input = () =>
      mock.terminalInputs
        .filter((item) => item.sessionId === sessionId)
        .map((item) => item.data)
        .join("");
    await expect.poll(input).toBe("\x1b[4;5R");
    await page.keyboard.insertText("ěščřžýáíé");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Control+c");
    await page.keyboard.press("Escape");
    await expect.poll(input).toBe("\x1b[4;5Rěščřžýáíé\r\x03\x1b");
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});

test("mobile tab list reserves legible activity labels for long topics, even when the active tab is idle", async ({
  page,
}, testInfo) => {
  const workspaceId = "ws-frontend";
  const busy = {
    workspaceId,
    panelId: "panel-claude",
    activity: "running",
    agentLike: true,
    hasUserInput: true,
    tabTitle: { primary: "Codex Search", suffix: "Přidání ikonky správce souborů do mobilního zobrazení" },
  };
  const idle = {
    workspaceId,
    panelId: "panel-shell",
    activity: "idle",
    tabTitle: { primary: "Zsh", suffix: "Spuštění lokálních kontrol projektu" },
  };
  const waiting = {
    workspaceId,
    panelId: "panel-dev",
    activity: "running",
    programStatus: "permission",
    tabTitle: { primary: "Automatické shrnutí session", suffix: "Claude Code" },
  };
  const mock = await startMockServer({
    fixture: "multi-workspace",
    patchState(payload) {
      payload.attention.byWorkspace = {};
      payload.attention.sessions = Object.fromEntries(
        [idle, busy, waiting].map((s) => [workspaceId + ":" + s.panelId, s]),
      );
    },
  });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, mock);
    await page.locator(".mobile-tab-picker__trigger").click();
    const list = page.locator(".mobile-tab-picker__dropdown");
    const running = list.locator(".mobile-tab-picker__status[data-busy]");
    const selected = list.locator(".mobile-tab-picker__item--active .mobile-tab-picker__status");
    await expect(selected).toHaveText("Idle");
    await expect(running).toHaveText("running");
    await expect(list.locator(".mobile-tab-picker__status--warning")).toHaveText("Permission");
    for (const [width, height] of [
      [390, 844],
      [320, 640],
      [768, 1024],
      [844, 390],
    ]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(
        (light) => {
          if (light) {
            document.documentElement.dataset.theme = "light";
            document.documentElement.dataset.palette = "autumn";
          } else {
            delete document.documentElement.dataset.theme;
            delete document.documentElement.dataset.palette;
          }
        },
        width === 390 || width === 768,
      );
      await expect(list).toBeVisible();
      const clipped = await list.evaluate((el) =>
        Array.from(el.querySelectorAll(".mobile-tab-picker__status[data-terminal], .mobile-tab-picker__row"))
          .filter((node) => node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1)
          .map((node) => node.textContent),
      );
      expect(clipped).toEqual([]);
      expect(await running.evaluate((el) => getComputedStyle(el, "::before").backgroundColor)).not.toBe(
        "rgba(0, 0, 0, 0)",
      );
      await page.screenshot({ path: testInfo.outputPath("tab-status-" + width + ".png") });
    }
    busy.activity = "done";
    mock.publishAttention(workspaceId, []);
    await expect(running).toHaveCount(0);
    await expect(list.locator(".mobile-tab-picker__status").filter({ hasText: "done" })).toBeVisible();
    idle.activity = "running";
    mock.publishAttention(workspaceId, []);
    await expect(selected).toHaveAttribute("data-busy", "true");
    await expect(page.locator(".mobile-tab-picker__trigger-status")).toHaveAttribute("data-busy", "true");
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});
