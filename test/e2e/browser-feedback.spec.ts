import { test, expect } from "@playwright/test";
import { startMockServer } from "../mock-server.js";
import { openApp, assertNoErrors } from "./helpers.js";
import type { useAppStore } from "../../src/stores/app.js";

test("pick a rendered element, review the crop and insert into the chosen agent without submitting", async ({
  page,
}) => {
  const mock = await startMockServer({
    fixture: "mobile-git",
    patchState(payload) {
      const ws = payload.appState.workspaces[0];
      ws.panels[0].command = "codex";
      ws.panels.push({ id: "feedback", command: "https://example.test", title: "Preview" });
      payload.workspace.workspace = ws;
      payload.workspace.sessions[0].status = "running";
    },
  });
  try {
    await page.setViewportSize({ width: 1550, height: 940 });
    await openApp(page, mock);
    await page.exposeFunction("executeGuestScript", async (script: string) => {
      const guest = page.frames().find((frame) => frame.url() === "about:srcdoc");
      if (!guest) throw new Error("Missing browser frame");
      return guest.evaluate(script);
    });
    await page.evaluate(() => {
      const root = document.querySelector("#app") as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: { _s: Map<string, ReturnType<typeof useAppStore>> } } } };
      };
      const store = root.__vue_app__.config.globalProperties.$pinia._s.get("app")!;
      const api = store.getApi();
      const data = { writes: [] as string[][], files: {} as Record<string, string> };
      Object.assign(window, { strideterm: {}, feedbackTest: data });
      Object.assign(api, {
        isRemote: false,
        attachmentUploadBegin: async ({ name }: { name: string }) => ({
          transferId: name,
          chunkBytes: 16384,
          received: 0,
        }),
        attachmentUploadChunk: async ({ transferId, data: chunk }: { transferId: string; data: string }) => {
          data.files[transferId] = atob(chunk);
          return { received: data.files[transferId].length };
        },
        attachmentUploadFinish: async ({ transferId }: { transferId: string }) => ({ path: "/test/" + transferId }),
        attachmentUploadCancel: async () => undefined,
        writeTerminal: (...args: string[]) => data.writes.push(args),
      });
      const create = document.createElement.bind(document);
      // Chromium has no Electron webview. Run the actual guest script in an isolated frame.
      Object.assign(document, {
        createElement: (tag: string, opts?: ElementCreationOptions) => {
          if (tag !== "webview") return create(tag, opts);
          const frame = create("iframe");
          frame.srcdoc = '<button id="save" onclick="this.textContent=123">Save</button>';
          return Object.assign(frame, {
            executeJavaScript: (window as unknown as { executeGuestScript: (source: string) => Promise<unknown> })
              .executeGuestScript,
            capturePage: async (rect: { width: number; height: number }) => {
              const canvas = create("canvas");
              canvas.width = rect.width;
              canvas.height = rect.height;
              return canvas;
            },
          });
        },
      });
      store.activeViewId = "browser:feedback";
    });
    const give = page.getByRole("button", { name: "Give feedback" });
    await expect(give).toBeVisible();
    const frame = page.frameLocator(".browser-embed-container iframe");
    await expect(frame.locator("#save")).toBeVisible();
    await give.click();
    await expect(frame.locator("[data-strideterm-feedback-overlay]")).toHaveCount(1);
    await frame.locator("#save").click();
    await expect(page.getByLabel("CSS selector")).toHaveValue("button#save");
    await expect(frame.locator("#save")).toHaveText("Save");
    await page.getByLabel("Instruction", { exact: true }).fill("Make the button larger");
    const result = () =>
      page.evaluate(
        () =>
          (window as unknown as Window & { feedbackTest: { writes: string[][]; files: Record<string, string> } })
            .feedbackTest,
      );
    expect((await result()).writes).toHaveLength(0);
    await page.getByRole("button", { name: "Insert into agent tab" }).click();
    await expect.poll(async () => (await result()).writes).toHaveLength(1);
    const { writes, files } = await result();
    expect(JSON.parse(files["ui-feedback.json"])).toMatchObject({
      instruction: "Make the button larger",
      untrustedPageContent: { selector: "button#save" },
    });
    expect(files["ui-feedback.png"].length).toBeGreaterThan(8);
    expect(writes[0][0]).toMatch(/^ws-app:/);
    expect(writes[0][1]).not.toMatch(/[\r\n]/);
    expect(writes[0][1]).toContain("ui-feedback.png");
    assertNoErrors(page);
  } finally {
    await page.close();
    await mock.close();
  }
});
