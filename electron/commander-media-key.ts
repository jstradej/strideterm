import type { BrowserWindow, GlobalShortcut } from "electron";

// On Apple keyboards F7 may arrive as Previous Track. Own that single media
// shortcut only while the file list has keyboard focus. Never request trust.
export function bindCommanderMediaKey(
  win: BrowserWindow,
  shortcuts: Pick<GlobalShortcut, "register" | "unregister">,
  trusted: () => boolean,
  report: (message: string) => void,
) {
  const contents = win.webContents;
  const accelerator = "MediaPreviousTrack";
  let listening = false;
  let registered = false;
  function release() {
    listening = false;
    if (!registered) return;
    registered = false;
    shortcuts.unregister(accelerator);
  }
  function send() {
    if (listening && !win.isDestroyed() && win.isFocused() && !contents.isDestroyed())
      contents.send("commander:folder-key");
  }
  contents.ipc.on("commander:list-focus", (event, active: unknown) => {
    if (event.senderFrame !== contents.mainFrame) return;
    if (active !== true || !win.isFocused()) return release();
    listening = true;
    if (registered || !trusted()) return;
    try {
      registered = shortcuts.register(accelerator, send);
      if (!registered) report("Previous Track is already in use.");
    } catch (error) {
      report(String(error));
    }
  });
  contents.on("before-input-event", (event, input) => {
    if (
      !listening ||
      !win.isFocused() ||
      input.type !== "keyDown" ||
      input.alt ||
      input.meta ||
      input.control ||
      input.shift
    )
      return;
    if (input.key !== "MediaTrackPrevious" && input.code !== "MediaTrackPrevious") return;
    event.preventDefault();
    if (!input.isAutoRepeat) send();
  });
  win.on("blur", release);
  win.on("closed", release);
  contents.on("render-process-gone", release);
  contents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) release();
  });
}
