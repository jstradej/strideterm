import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { expect, test, vi } from "vitest";
import { bindCommanderMediaKey } from "./commander-media-key.js";

test("Commander forwards Previous Track while the list is focused and leaves real F7 to the renderer", () => {
  const ipc = new EventEmitter();
  const mainFrame = {};
  const contents = Object.assign(new EventEmitter(), { ipc, mainFrame, send: vi.fn(), isDestroyed: () => false });
  const win = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => false,
    isFocused: () => true,
  });
  const register = vi.fn((_key: string, _send: () => void) => true);
  const unregister = vi.fn();
  let trusted = false;
  bindCommanderMediaKey(win as unknown as BrowserWindow, { register, unregister }, () => trusted, vi.fn());
  const event = { preventDefault: vi.fn() };
  const key = { type: "keyDown", key: "MediaTrackPrevious" };
  ipc.emit("commander:list-focus", { senderFrame: {} }, true);
  contents.emit("before-input-event", event, key);
  expect(event.preventDefault).not.toHaveBeenCalled();
  ipc.emit("commander:list-focus", { senderFrame: mainFrame }, true);
  expect(register).not.toHaveBeenCalled();
  contents.emit("before-input-event", event, { ...key, key: "F7" });
  contents.emit("before-input-event", event, { ...key, shift: true });
  expect(event.preventDefault).not.toHaveBeenCalled();
  contents.emit("before-input-event", event, key);
  expect(contents.send).toHaveBeenCalledTimes(1);
  trusted = true;
  ipc.emit("commander:list-focus", { senderFrame: mainFrame }, true);
  const send = register.mock.calls[0][1];
  send();
  win.emit("blur");
  expect(unregister).toHaveBeenCalledWith("MediaPreviousTrack");
  send();
  expect(contents.send).toHaveBeenCalledTimes(2);
});
