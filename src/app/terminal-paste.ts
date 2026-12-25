import { userFacingMessage } from "../lib/error-message.js";
import type { TerminalControllerApi } from "./terminal-controller.js";

export interface TerminalImagePasteCtx {
  sessionId: string;
  api: TerminalControllerApi;
  pasteImage: TerminalControllerApi["pasteClipboardImageForTerminal"];
  canPasteImage: boolean;
  isImagePasteEnabled: () => boolean;
}

export function createTerminalImagePaste(ctx: TerminalImagePasteCtx) {
  const { sessionId, api, pasteImage, canPasteImage, isImagePasteEnabled } = ctx;
  async function reportImagePasteError(body: string): Promise<void> {
    try {
      const [{ useNotificationStore }, { useAppStore }] = await Promise.all([
        import("../stores/notifications.js"),
        import("../stores/app.js"),
      ]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const profileId = ((useAppStore() as any).activeProfile?.id as string) || "default";
      useNotificationStore().showError("Paste image failed", body, { profileId });
    } catch {
      // Notification store init failed — at this point we already
      // logged via api.logRenderer, so swallow to avoid recursing.
    }
  }
  let sshPasteInFlight = false;
  // A slow link would otherwise leave the user staring at an unchanged terminal.
  async function uploadScreenshot(
    target: { workspaceId: string; panelId: string },
    localPath: string,
  ): Promise<string> {
    let settled = false;
    let dismissToast: (() => void) | null = null;
    const timer = window.setTimeout(() => {
      void import("../stores/notifications.js")
        .then(({ useNotificationStore }) => {
          if (settled) return;
          const store = useNotificationStore();
          const id = store.pushEphemeralToast({
            title: "Paste image",
            body: "Uploading screenshot to the SSH host…",
            durationMs: 0,
          });
          dismissToast = () => store.dismissPersistentToast(id);
        })
        .catch(() => {});
    }, 400);
    try {
      return (await api.sshFilePasteImage!({ ...target, localPath })).path;
    } finally {
      settled = true;
      window.clearTimeout(timer);
      (dismissToast as (() => void) | null)?.();
    }
  }
  async function tryImagePasteToTerminal(): Promise<boolean> {
    if (!canPasteImage || !pasteImage) return false;
    if (!isImagePasteEnabled()) return false;
    const sshTarget = api.sshFilePasteImage ? (api.getSshPasteTarget?.(sessionId) ?? null) : null;
    if (!sshTarget) return pasteImageInto(null);
    // A second paste while one is saving or uploading is ignored, not queued.
    if (sshPasteInFlight) return true;
    sshPasteInFlight = true;
    try {
      return await pasteImageInto(sshTarget);
    } finally {
      sshPasteInFlight = false;
    }
  }
  async function pasteImageInto(sshTarget: { workspaceId: string; panelId: string } | null): Promise<boolean> {
    if (!pasteImage) return false;
    let result: Awaited<ReturnType<typeof pasteImage>>;
    try {
      result = await pasteImage();
    } catch (err) {
      const msg = userFacingMessage(err, "Unknown error");
      api.logRenderer?.("error", "[clipboard-paste] IPC threw", { error: msg });
      void reportImagePasteError(`Couldn't paste image into terminal: ${msg}`);
      return false;
    }
    if (!result?.ok) {
      const reason = "reason" in result ? result.reason : undefined;
      // "no-image" is the expected path for right-click on a
      // text-only clipboard — stay silent so the caller can fall
      // back to text paste. Any other reason means the backend
      // actually tried to save and failed (mkdir / write); surface
      // it so the keystroke doesn't vanish without a trace.
      if (reason && reason !== "no-image") {
        api.logRenderer?.("error", "[clipboard-paste] backend reported error", { reason });
        void reportImagePasteError(
          `Couldn't save screenshot to the clipboard-image folder: ${reason}. ` +
            `Check Settings → Terminal → Image paste → Screenshot folder.`,
        );
      }
      return false;
    }
    let typedPath = result.path;
    if (sshTarget) {
      try {
        typedPath = await uploadScreenshot(sshTarget, result.path);
      } catch (err) {
        // System SSH / WSL tabs have no SFTP: the local path is all there is, as before.
        if ((err as { code?: unknown } | null)?.code !== "unsupported-host") {
          const msg = userFacingMessage(err, "Unknown error");
          api.logRenderer?.("error", "[clipboard-paste] SSH upload failed", { error: msg });
          void reportImagePasteError(`Couldn't upload the screenshot to the SSH host: ${msg}`);
          return true;
        }
      }
    }
    // Quote the path so spaces survive; double quotes inside a
    // path are illegal on Windows and rare elsewhere, but escape
    // them defensively.
    const quoted = `"${typedPath.replace(/"/g, '\\"')}"`;
    api.writeTerminal(sessionId, quoted);
    return true;
  }

  return { reportImagePasteError, tryImagePasteToTerminal };
}
