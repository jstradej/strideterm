import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";

test("resume agent conversations from the session navigator with keyboard and confirmation", async ({ page }) => {
  const mock = await startMockServer({ fixture: "mobile-git" });
  try {
    await page.setViewportSize({ width: 1550, height: 940 });
    await openApp(page, mock);
    await page.evaluate(() => {
      const pinia = (
        document.querySelector("#app") as HTMLElement & {
          __vue_app__?: {
            config: {
              globalProperties: {
                $pinia: {
                  _s: Map<
                    string,
                    {
                      getApi: () => { isRemote: boolean; listAgentConversations?: () => Promise<unknown[]> };
                      filteredWorkspaces: {
                        find: (
                          predicate: (workspace: { id: string; cwd?: string }) => boolean,
                        ) => { cwd?: string } | undefined;
                      };
                      quickAddTemplateTab: (...args: unknown[]) => Promise<void>;
                      activateView: (id: string) => Promise<void>;
                    }
                  >;
                };
              };
            };
          };
        }
      ).__vue_app__!.config.globalProperties.$pinia;
      const store = pinia._s.get("app")!;
      const conversation = {
        workspaceId: "ws-app",
        provider: "codex",
        sessionId: "12345678-1234-1234-1234-123456789abc",
        cwd: store.filteredWorkspaces.find((workspace: { id: string }) => workspace.id === "ws-app")?.cwd || "/repo",
        updatedAt: "2026-12-22T12:00:00.000Z",
      };
      const liveConversation = {
        ...conversation,
        sessionId: "22345678-1234-1234-1234-123456789abc",
        liveViewId: "ws-app:worker",
      };
      const api = store.getApi();
      api.isRemote = false;
      api.listAgentConversations = async () => [conversation, liveConversation];
      (window as Window & { __resumeCalls?: unknown[] }).__resumeCalls = [];
      store.quickAddTemplateTab = async (...args: unknown[]) => {
        (window as Window & { __resumeCalls?: unknown[] }).__resumeCalls!.push(args);
      };
      store.activateView = async (id: string) => {
        (window as Window & { __resumeActivations?: string[] }).__resumeActivations = [
          ...((window as Window & { __resumeActivations?: string[] }).__resumeActivations || []),
          id,
        ];
      };
    });

    const openNavigator = async () => {
      await page.getByRole("button", { name: /^Search files/ }).click();
      await page.getByRole("button", { name: "Sessions", exact: true }).click();
    };
    await openNavigator();
    const search = page.getByRole("combobox", { name: "Search workspaces and tabs" });
    await search.fill("12345678-1234-1234-1234-123456789abc");
    await expect(page.getByText("Recent agent conversations")).toBeVisible();
    await expect(page.getByRole("option", { name: /Resume codex/ })).toBeVisible();
    await search.press("ArrowDown");
    await expect(page.getByRole("option", { name: /Resume codex/ })).toHaveAttribute("aria-selected", "true");
    await search.press("Enter");
    const confirm = page.locator(".confirm-dialog");
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText("Resume codex conversation?");
    await confirm.getByRole("button", { name: "Resume", exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => (window as Window & { __resumeCalls?: unknown[] }).__resumeCalls))
      .toHaveLength(1);
    expect(await page.evaluate(() => (window as Window & { __resumeCalls?: unknown[] }).__resumeCalls![0])).toEqual([
      "codex resume 12345678-1234-1234-1234-123456789abc",
      "Resume codex",
      expect.any(String),
      { workspaceId: "ws-app", agentResume: true },
    ]);

    await openNavigator();
    await page
      .getByRole("combobox", { name: "Search workspaces and tabs" })
      .fill("22345678-1234-1234-1234-123456789abc");
    await page.getByRole("combobox", { name: "Search workspaces and tabs" }).press("ArrowDown");
    await page.getByRole("combobox", { name: "Search workspaces and tabs" }).press("Enter");
    await expect
      .poll(() => page.evaluate(() => (window as Window & { __resumeActivations?: string[] }).__resumeActivations))
      .toEqual(["ws-app:worker"]);
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});
