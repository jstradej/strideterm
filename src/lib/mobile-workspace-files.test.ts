import { afterEach, expect, test, vi } from "vitest";
import { requestWorkspaceFileCapabilities, saveHostFileToPhone } from "./mobile-workspace-files.js";

const path = { rootPath: "/workspace", relativePath: "docs/notes.txt" };
afterEach(() => {
  delete window.StridetermHost;
});

test("negotiates file support with the native WebView", () => {
  const receive = vi.fn();
  const postMessage = vi.fn();
  window.StridetermHost = { postMessage };
  const stop = requestWorkspaceFileCapabilities(receive);
  expect(JSON.parse(postMessage.mock.calls[0][0])).toEqual({ type: "workspace-file-capabilities" });
  window.dispatchEvent(
    new CustomEvent("strideterm:workspace-file-capabilities", {
      detail: { save: true, upload: true, streamSave: true },
    }),
  );
  expect(receive).toHaveBeenCalledWith({ save: true, upload: true, streamSave: true });
  stop();
});

function simulatePicker(status: string) {
  const messages: Array<Record<string, unknown>> = [];
  window.StridetermHost = {
    postMessage: (raw) => {
      const message = JSON.parse(raw);
      messages.push(message);
      if (message.type !== "workspace-file-save") return;
      const { requestId, offset, eof } = message;
      const ack = (id: string, value: string) =>
        window.dispatchEvent(
          new CustomEvent("strideterm:workspace-file-save-result", {
            detail: { requestId: id, offset, status: value },
          }),
        );
      ack("other-request", "error");
      ack(requestId, eof ? status : "ok");
    },
  };
  return messages;
}

test("forwards ordered blocks and waits for the picker to accept the final block", async () => {
  const messages = simulatePicker("ok");
  const read = vi
    .fn()
    .mockResolvedValueOnce({ data: btoa("abcd"), size: 6, eof: false })
    .mockResolvedValueOnce({ data: btoa("ef"), size: 6, eof: true });
  await expect(saveHostFileToPhone(read, path, "notes.txt")).resolves.toBe(true);
  expect(read.mock.calls.map(([request]) => request.offset)).toEqual([0, 4]);
  expect(messages).toEqual([
    {
      type: "workspace-file-save",
      requestId: expect.any(String),
      offset: 0,
      name: "notes.txt",
      data: btoa("abcd"),
      eof: false,
    },
    {
      type: "workspace-file-save",
      requestId: messages[0].requestId,
      offset: 4,
      name: "notes.txt",
      data: btoa("ef"),
      eof: true,
    },
  ]);
});

test("a cancelled picker reports no success even for an empty file", async () => {
  simulatePicker("cancelled");
  await expect(saveHostFileToPhone(async () => ({ data: "", size: 0, eof: true }), path, "notes.txt")).resolves.toBe(
    false,
  );
});

test.each([
  { data: "", size: 6, eof: false },
  { data: btoa("a"), size: 6, eof: true },
  { data: btoa("a"), size: 64 * 1024 * 1024 + 1, eof: false },
])("aborts an invalid or oversized download before opening the picker", async (block) => {
  const messages = simulatePicker("ok");
  await expect(saveHostFileToPhone(async () => block, path, "notes.txt")).rejects.toThrow();
  expect(messages).toEqual([{ type: "workspace-file-cancel", requestId: expect.any(String) }]);
});

test("streaming pickers can start a large download and cancel before reading the rest", async () => {
  const postMessage = vi.fn((raw: string) => {
    const { requestId, offset } = JSON.parse(raw);
    window.dispatchEvent(
      new CustomEvent("strideterm:workspace-file-save-result", {
        detail: { requestId, offset, status: "cancelled" },
      }),
    );
  });
  window.StridetermHost = { postMessage };
  const read = vi.fn().mockResolvedValue({ data: btoa("first"), size: 128 * 1024 * 1024, eof: false });
  await expect(saveHostFileToPhone(read, path, "large.bin", true)).resolves.toBe(false);
  expect(read).toHaveBeenCalledTimes(1);
  expect(postMessage).toHaveBeenCalledTimes(1);
});
