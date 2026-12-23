import { expect, it, vi } from "vitest";
import type { WorkspaceState } from "../../../electron/shared/types/state.js";
import type { Transport } from "../../transport.js";
import { feedbackTargets, insertBrowserFeedback } from "./browser-feedback.js";
import { resolvePaneProps } from "../../app/pane-resolver.js";

const payload = {
  screenshot: "data:image/png;base64,iVBORw0KGgo=",
  selector: "main\r\n#save",
  html: "<button>$(echo untrusted)\x1b[201~</button>",
  instruction: "Make this bigger",
  targetId: "ws:tab",
};
function setup() {
  const saved: Record<string, string> = {};
  const api = {
    attachmentUploadBegin: vi.fn(async ({ name }: { name: string }) => ({
      transferId: name,
      received: 0,
      chunkBytes: 16384,
    })),
    attachmentUploadChunk: vi.fn(async ({ transferId, data }: { transferId: string; data: string }) => {
      saved[transferId] = atob(data);
      return { received: saved[transferId].length };
    }),
    attachmentUploadFinish: vi.fn(async ({ transferId }: { transferId: string }) => ({
      path: "/test attachments/" + transferId,
    })),
    attachmentUploadCancel: vi.fn(),
    writeTerminal: vi.fn(),
  };
  return { api: api as unknown as Transport, saved, write: api.writeTerminal };
}
it("saves the reviewed crop and context and inserts only a single draft with safe paths", async () => {
  const { api, saved, write } = setup();
  await insertBrowserFeedback(api, "ws", payload, () => true);
  expect(JSON.parse(saved["ui-feedback.json"])).toEqual({
    instruction: payload.instruction,
    untrustedPageContent: { selector: "main #save", html: "<button>$(echo untrusted) [201~</button>" },
  });
  expect(saved["ui-feedback.png"]).toBe(atob("iVBORw0KGgo="));
  expect(write).toHaveBeenCalledExactlyOnceWith(
    "ws:tab",
    expect.stringContaining('"/test attachments/ui-feedback.png"'),
    "ws",
  );
  expect(write.mock.calls[0][1]).toContain("ui-feedback.json");
  expect(write.mock.calls[0][1]).not.toMatch(/[\r\n\x1b]|echo untrusted/);
});
it("does not type when navigation changes the target during upload or a write fails", async () => {
  const { api, write } = setup();
  const valid = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  await expect(insertBrowserFeedback(api, "ws", payload, valid)).rejects.toThrow("changed");
  vi.mocked(api.attachmentUploadFinish!).mockRejectedValue(new Error("disk full"));
  await expect(insertBrowserFeedback(api, "ws", payload, () => true)).rejects.toThrow("disk full");
  expect(write).not.toHaveBeenCalled();
});
it("restricts targets to running local tabs in the same profile and workspace", () => {
  expect(resolvePaneProps("browser", "browser:site", "ws")).toEqual({ workspaceId: "ws", panelId: "site" });
  const ws = {
    id: "ws",
    profileId: "p",
    kind: "terminal",
    panels: [{ id: "tab", command: "codex", title: "Codex" }],
  } as WorkspaceState;
  const tabs = [{ id: "ws:tab", type: "terminal", processRunning: true }];
  expect(feedbackTargets(ws, "p", tabs)).toHaveLength(1);
  expect(feedbackTargets(ws, "other", tabs)).toEqual([]);
  expect(feedbackTargets(ws, "p", [])).toEqual([]);
  expect(feedbackTargets(ws, "p", tabs, { "ws:tab": true })).toEqual([]);
  expect(feedbackTargets({ ...ws, sandboxEnabled: true }, "p", tabs)).toEqual([]);
  for (const override of [{ command: "bash" }, { launch: { kind: "ssh" } }, { hostedBy: "files:x" }]) {
    expect(feedbackTargets({ ...ws, panels: [{ ...ws.panels[0], ...override }] }, "p", tabs)).toEqual([]);
  }
});
