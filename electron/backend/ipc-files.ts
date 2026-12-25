import { cancelFileSearch } from "./file-search.js";
import { type ipcMain, dialog, BrowserWindow, shell, clipboard, ClipboardItem } from "electron";
import path from "node:path";
import { homedir } from "node:os";
import { realpath, stat, mkdir, writeFile, readFile } from "node:fs/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import { type FolderGrant, type Runtime } from "./ipc-support.js";
import { withOperationPromise } from "./effect/runtime.js";
import { fileUploadSchema } from "../shared/file-upload.js";
import { fileReadChunkSchema } from "../shared/file-download.js";
import { CommanderAccess, commanderScope, coversFolder } from "./commander-access.js";
import * as fm from "./file-manager.js";
import * as attachments from "./attachments.js";
import * as attachmentTransfer from "./attachment-transfer.js";
import { localAttachmentRoot } from "./attachment-root.js";
import { listRecentAttachments } from "./recent-attachments.js";
import type { AppState } from "../shared/types/state.js";
import {
  attachmentReadSchema,
  attachmentTransferSchema,
  attachmentUploadBeginSchema,
  attachmentUploadChunkSchema,
} from "../shared/attachment-upload.js";
import { isRiskyExecutable } from "./executable-paths.js";
import {
  validateIpc,
  browsePathsSchema,
  fileSearchSchema,
  fileContentSearchSchema,
  fileListSchema,
  attachmentWorkspaceSchema,
  attachmentWorkspaceDeleteSchema,
  fileReadSchema,
  filePreviewSchema,
  fileWriteSchema,
  fileCreateSchema,
  fileRenameSchema,
  fileDeleteSchema,
  fileGitIgnoreSchema,
  fileMoveSchema,
  fileGitStatusSchema,
  fileGitRefsSchema,
  fileGitDiffSchema,
  fileCommitFilesSchema,
  fileCommitDiffSchema,
} from "./ipc-schemas.js";

export interface FileIpcCtx {
  runtime: Runtime;
  handle: (channel: string, listener: Parameters<typeof ipcMain.handle>[1]) => void;
  getWindowIdByWebContentsId: ((webContentsId: number) => string | undefined) | undefined;
  access: CommanderAccess;
  commanderGrants: WeakMap<Electron.WebContents, FolderGrant>;
  localWorkspace: (sender: Electron.WebContents) => ReturnType<Runtime["commanderWorkspace"]> | null;
  currentGrant: (sender: Electron.WebContents) => FolderGrant | undefined;
  confirmRiskyOpen: (event: Electron.IpcMainInvokeEvent, absPath: string) => Promise<"open" | "reveal" | "cancel">;
}

/**
 * Wraps a raw OS clipboard format name (CF_HDROP, public.file-url, …) in the
 * custom MIME type Electron 44's W3C-aligned clipboard uses to address it.
 * Before 44 these were passed bare to read/writeBuffer.
 */
function osClipboardFormat(name: string): string {
  return `electron application/osclipboard;format="${name}"`;
}

export function registerFileIpc(ctx: FileIpcCtx): void {
  const {
    runtime,
    handle,
    getWindowIdByWebContentsId,
    access,
    commanderGrants,
    localWorkspace,
    currentGrant,
    confirmRiskyOpen,
  } = ctx;

  handle("fs:probe-directory", async (_event, cwd) =>
    withOperationPromise({ opId: "fs:probe-directory" }, () => runtime.probeDirectory(String(cwd || ""))),
  );

  function attachmentRoot(workspaceId: string, windowId: string): string {
    const workspaces =
      (runtime.getPayload() as unknown as { appState?: { workspaces?: Array<Record<string, unknown>> } }).appState
        ?.workspaces ?? [];
    const slots =
      (runtime.getPayload() as unknown as { appState?: { windowSlots?: Array<{ id?: string; profileId?: string }> } })
        .appState?.windowSlots ?? [];
    const profileId = slots.find((slot) => slot.id === windowId)?.profileId || "default";
    const workspace = workspaces.find(
      (item) => String(item.id ?? "") === workspaceId && String(item.profileId ?? "default") === profileId,
    );
    return localAttachmentRoot(workspace);
  }
  handle("attachment:list", async (_event, payload) => {
    const p = validateIpc(attachmentWorkspaceSchema, payload, "attachment:list");
    return attachments.list(attachmentRoot(p.workspaceId, getWindowIdByWebContentsId?.(_event.sender.id) ?? ""));
  });
  // Every profile's recent attachments, for this machine's own windows only: no remote route, refused in a window
  // attached to another desktop. Profiles are no boundary on the desktop; a phone stays confined to its profile.
  handle("attachment:list-all", async () => {
    const appState = (runtime.getPayload() as unknown as { appState?: Pick<AppState, "profiles" | "workspaces"> })
      .appState;
    return listRecentAttachments({ profiles: appState?.profiles ?? [], workspaces: appState?.workspaces ?? [] });
  });
  handle("attachment:delete", async (_event, payload) => {
    const p = validateIpc(attachmentWorkspaceDeleteSchema, payload, "attachment:delete");
    return attachments.remove(
      attachmentRoot(p.workspaceId, getWindowIdByWebContentsId?.(_event.sender.id) ?? ""),
      p.transferId,
      p.name,
    );
  });
  // The transfer owner is the calling window: another window can neither continue nor finish its upload.
  const attachmentCaller = (event: { sender: { id: number } }) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    if (!windowId) throw new Error("Attachment upload needs a caller identity");
    return windowId;
  };
  handle("attachment:upload:begin", async (event, payload) => {
    const p = validateIpc(attachmentUploadBeginSchema, payload, "attachment:upload:begin");
    const windowId = attachmentCaller(event);
    return attachmentTransfer.begin(attachmentRoot(p.workspaceId, windowId), p, windowId);
  });
  handle("attachment:upload:chunk", async (event, payload) => {
    const p = validateIpc(attachmentUploadChunkSchema, payload, "attachment:upload:chunk");
    const windowId = attachmentCaller(event);
    return attachmentTransfer.chunk(attachmentRoot(p.workspaceId, windowId), p, windowId);
  });
  handle("attachment:upload:finish", async (event, payload) => {
    const p = validateIpc(attachmentTransferSchema, payload, "attachment:upload:finish");
    const windowId = attachmentCaller(event);
    return attachmentTransfer.finish(attachmentRoot(p.workspaceId, windowId), p, windowId);
  });
  handle("attachment:upload:cancel", async (event, payload) => {
    const p = validateIpc(attachmentTransferSchema, payload, "attachment:upload:cancel");
    const windowId = attachmentCaller(event);
    return attachmentTransfer.cancel(attachmentRoot(p.workspaceId, windowId), p, windowId);
  });
  handle("attachment:read", async (event, payload) => {
    const p = validateIpc(attachmentReadSchema, payload, "attachment:read");
    return attachmentTransfer.read(
      attachmentRoot(p.workspaceId, getWindowIdByWebContentsId?.(event.sender.id) ?? ""),
      p,
    );
  });

  // --- File manager ---
  handle("commander:parent", async ({ sender }, root: unknown, drive?: unknown) => {
    const ws = localWorkspace(sender);
    const owner = BrowserWindow.fromWebContents(sender);
    if (!owner || !ws || typeof root !== "string" || (root !== ws.cwd && root !== currentGrant(sender)?.root))
      throw new Error("Only a local, non-isolated Files workspace can open its parent folder.");
    const resolved = path.resolve(root);
    const volume = path.parse(resolved).root;
    const parent = drive === true ? volume : path.dirname(resolved);
    const disk = parent === volume;
    if ((disk ? !fm.isLocalDriveRoot(parent) : fm.isSensitivePath(parent)) || (await realpath(parent)) !== parent)
      throw new Error("Cannot open a protected or linked folder.");
    const scope = commanderScope(ws);
    const version = access.version(scope);
    const grant = currentGrant(sender);
    const localDrive = fm.isLocalDriveRoot(volume);
    let remember = false;
    if (!(grant && coversFolder(grant.root, parent)) && !(await access.allows(scope, parent))) {
      const choice = await dialog.showMessageBox(owner, {
        type: "question",
        buttons: ["Cancel", "Allow access"],
        defaultId: 0,
        cancelId: 0,
        checkboxLabel: localDrive ? `Always allow this workspace to access the entire drive (${volume})` : undefined,
        checkboxChecked: false,
        message: disk ? "Allow Commander to access this entire drive?" : "Open the parent folder in Commander?",
        detail:
          parent +
          "\n\n" +
          (disk
            ? "Allow this window to read and change files across this drive."
            : "Allow this window to read and change files in this folder and its subfolders.") +
          (localDrive
            ? "\n\nChecking the box allows reading and changing files across the entire drive without asking again, even after restart. Protected paths and system permissions still apply."
            : ""),
      });
      if (choice.response !== 1) return null;
      remember = localDrive && choice.checkboxChecked;
    }
    function checkWorkspace() {
      const active = localWorkspace(sender);
      if (!active || commanderScope(active) !== scope || access.version(scope) !== version)
        throw new Error("The workspace or folder access changed.");
    }
    if ((await realpath(parent)) !== parent) throw new Error("The folder changed.");
    checkWorkspace();
    if (remember) {
      await access.remember(scope, volume, version);
      checkWorkspace();
    }
    commanderGrants.set(sender, { scope, version, root: parent });
    return parent;
  });
  handle("commander:forget-folders", async ({ sender }) => {
    const ws = localWorkspace(sender);
    if (!ws) throw new Error("Only a local, non-isolated Files workspace can manage folder access.");
    await access.forget(commanderScope(ws));
  });
  const searchSenders = new WeakSet<Electron.WebContents>();
  handle("file:search", async (event, payload) => {
    const p = validateIpc(fileSearchSchema, payload, "file:search");
    const owner = "desktop:" + event.sender.id;
    if (!searchSenders.has(event.sender)) {
      searchSenders.add(event.sender);
      event.sender.once("destroyed", () => cancelFileSearch(owner));
    }
    return fm.searchWorkspaceFiles(owner, p);
  });
  const contentSearchSenders = new WeakSet<Electron.WebContents>();
  handle("file:content-search", async ({ sender }, payload) => {
    const owner = "desktop:" + sender.id;
    if (!contentSearchSenders.has(sender)) {
      contentSearchSenders.add(sender);
      sender.once("destroyed", () => fm.cancelFileContentSearch(owner));
    }
    const ws = localWorkspace(sender);
    if (!ws) throw new Error("File content search is available only in a local Files workspace.");
    const request = validateIpc(fileContentSearchSchema, payload, "file:content-search");
    if (path.resolve(request.rootPath) !== path.resolve(ws.cwd)) throw new Error("The Files workspace changed.");
    const result = await fm.withCallerProfile(ws.profileId || "default", () =>
      fm.searchWorkspaceFileContents(owner, request),
    );
    const current = localWorkspace(sender);
    if (!current || current.id !== ws.id || current.profileId !== ws.profileId || current.cwd !== ws.cwd)
      throw new Error("The Files workspace changed.");
    return result;
  });
  handle("file:list", async (_event, payload) =>
    withOperationPromise({ opId: "file:list" }, async () => {
      const p = validateIpc(fileListSchema, payload, "file:list");
      return fm.listDirectory(p.rootPath, p.relativePath);
    }),
  );
  handle("file:tree", async (_event, payload) =>
    withOperationPromise({ opId: "file:tree" }, async () => {
      const p = validateIpc(fileListSchema, payload, "file:tree");
      return fm.getDirectoryTree(p.rootPath, p.relativePath);
    }),
  );
  handle("file:preview", async (event, payload) =>
    withOperationPromise({ opId: "file:preview" }, async () => {
      const p = validateIpc(filePreviewSchema, payload, "file:preview");
      return fm.readFilePreview(
        p.rootPath,
        p.relativePath,
        p.quickView
          ? {
              allowFileUrl: event.senderFrame?.url.startsWith("file://"),
              thumbnail: fm.desktopImageThumbnail,
            }
          : undefined,
      );
    }),
  );
  handle("file:read", async (_event, payload) =>
    withOperationPromise({ opId: "file:read" }, async () => {
      const p = validateIpc(fileReadSchema, payload, "file:read");
      return fm.readFileContent(p.rootPath, p.relativePath);
    }),
  );
  handle("file:read-chunk", async (_event, payload) =>
    withOperationPromise({ opId: "file:read-chunk" }, async () => {
      const p = validateIpc(fileReadChunkSchema, payload, "file:read-chunk");
      return fm.readFileChunk(p.rootPath, p.relativePath, p.offset, p.length);
    }),
  );
  handle("file:write", async (_event, payload) =>
    withOperationPromise({ opId: "file:write" }, async () => {
      const p = validateIpc(fileWriteSchema, payload, "file:write");
      return fm.writeFileContent(p.rootPath, p.relativePath, p.content, p.expectedMtimeMs);
    }),
  );
  handle("file:upload", async (_event, payload) =>
    withOperationPromise({ opId: "file:upload" }, async () =>
      fm.uploadFile(validateIpc(fileUploadSchema, payload, "file:upload")),
    ),
  );
  handle("file:create-file", async (_event, payload) =>
    withOperationPromise({ opId: "file:create-file" }, async () => {
      const p = validateIpc(fileCreateSchema, payload, "file:create-file");
      return fm.createFile(p.rootPath, p.parentPath, p.name);
    }),
  );
  handle("file:create-dir", async (_event, payload) =>
    withOperationPromise({ opId: "file:create-dir" }, async () => {
      const p = validateIpc(fileCreateSchema, payload, "file:create-dir");
      return fm.createDirectory(p.rootPath, p.parentPath, p.name);
    }),
  );
  handle("file:rename", async (_event, payload) =>
    withOperationPromise({ opId: "file:rename" }, async () => {
      const p = validateIpc(fileRenameSchema, payload, "file:rename");
      return fm.renameEntry(p.rootPath, p.relativePath, p.newName);
    }),
  );
  handle("file:delete", async (_event, payload) =>
    withOperationPromise({ opId: "file:delete" }, async () => {
      const p = validateIpc(fileDeleteSchema, payload, "file:delete");
      return fm.deleteEntry(p.rootPath, p.relativePath);
    }),
  );
  handle("file:git-ignore", async (_event, payload) =>
    withOperationPromise({ opId: "file:git-ignore" }, async () => {
      const p = validateIpc(fileGitIgnoreSchema, payload, "file:git-ignore");
      return fm.addToGitignore(p.rootPath, p.relativePath, p.isDirectory === true);
    }),
  );
  handle("file:move", async (_event, payload) =>
    withOperationPromise({ opId: "file:move" }, async () => {
      const p = validateIpc(fileMoveSchema, payload, "file:move");
      return fm.moveEntry(p.rootPath, p.fromPath, p.toPath);
    }),
  );
  handle("file:copy", async (_event, payload) =>
    withOperationPromise({ opId: "file:copy" }, async () => {
      const p = validateIpc(fileMoveSchema, payload, "file:copy");
      return fm.copyEntry(p.rootPath, p.fromPath, p.toPath);
    }),
  );
  handle("file:open-in-explorer", async (_event, payload) =>
    withOperationPromise({ opId: "file:open-in-explorer" }, async () => {
      const p = validateIpc(fileReadSchema, payload, "file:open-in-explorer");
      const absPath = fm.resolveWorkspaceAbsPath(p.rootPath, p.relativePath);
      shell.showItemInFolder(absPath);
    }),
  );
  handle("file:clipboard-copy", async (_event, payload) =>
    withOperationPromise({ opId: "file:clipboard-copy" }, async () => {
      const p = validateIpc(fileReadSchema, payload, "file:clipboard-copy");
      const absPath = fm.resolveWorkspaceAbsPath(p.rootPath, p.relativePath);
      // The absolute path as plain text is the fallback that works
      // everywhere (paste into a terminal, editor, address bar); the raw
      // OS format next to it is what makes file managers (Finder,
      // Explorer, GNOME Files) treat the paste as a real file copy.
      // Electron 44's write() commits every entry atomically, so both
      // land in one shot instead of clobbering each other.
      const entries: Record<string, string | Blob> = { "text/plain": absPath };
      if (process.platform === "darwin") {
        // NSPasteboard accepts a single file URL via the public.file-url UTI.
        const fileURL = pathToFileURL(absPath).href;
        entries[osClipboardFormat("public.file-url")] = new Blob([Buffer.from(fileURL, "utf8")]);
      } else if (process.platform === "win32") {
        // CF_HDROP: DROPFILES header (20 bytes) + UTF-16LE filenames,
        // null-separated and double-null-terminated.
        const header = Buffer.alloc(20);
        header.writeUInt32LE(20, 0); // pFiles offset
        header.writeInt32LE(0, 4); // pt.x
        header.writeInt32LE(0, 8); // pt.y
        header.writeUInt32LE(0, 12); // fNC
        header.writeUInt32LE(1, 16); // fWide = 1 (Unicode)
        const list = Buffer.from(absPath + "\0\0", "utf16le");
        entries[osClipboardFormat("CF_HDROP")] = new Blob([Buffer.concat([header, list])]);
      } else {
        // Linux/BSD: text/uri-list is the cross-DE standard; GNOME also
        // honors x-special/gnome-copied-files for "Paste" in Files/Nautilus.
        const fileURL = pathToFileURL(absPath).href;
        entries[osClipboardFormat("text/uri-list")] = new Blob([Buffer.from(fileURL + "\n", "utf8")]);
        entries[osClipboardFormat("x-special/gnome-copied-files")] = new Blob([
          Buffer.from(`copy\n${fileURL}`, "utf8"),
        ]);
      }
      try {
        await clipboard.write([new ClipboardItem(entries)]);
      } catch {
        // A platform that rejects the raw format would otherwise take the
        // plain-text path down with it — the whole write is atomic — so
        // retry with text alone rather than leaving the clipboard untouched.
        await clipboard.write([new ClipboardItem({ "text/plain": absPath })]);
      }
    }),
  );
  // Image-aware terminal paste. When the user presses Ctrl/Cmd+V in a
  // terminal and the clipboard holds an image (e.g. Snipping Tool /
  // Print Screen / ShareX / Greenshot), xterm's text-only paste does
  // nothing. This handler returns a usable file path the renderer can
  // type into the terminal instead — Claude Code, Codex, etc. then
  // read the image off disk.
  //
  // Resolution order:
  //   1. If the clipboard already contains a file path (CF_HDROP on
  //      Windows, public.file-url on macOS, text/uri-list on Linux)
  //      that points to an existing image file, return it as-is —
  //      avoids saving the screenshot twice when the source tool
  //      (ShareX etc.) already wrote it to disk.
  //   2. Otherwise read the raw bitmap from the clipboard, save it as
  //      a PNG to ~/Pictures/Screenshots/strideterm-<timestamp>.png
  //      (created if missing) and return the new path.
  //   3. If neither path nor bitmap is in the clipboard, return
  //      { ok: false } so the renderer falls back to plain-text paste.
  handle("clipboard:paste-image", async () =>
    withOperationPromise({ opId: "clipboard:paste-image" }, async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- runtime payload type is open by design
      const settings = (runtime.getPayload() as any)?.appState?.settings || {};
      // Master switch — when off, defense-in-depth bail before we touch
      // the clipboard or the filesystem. The renderer also skips its
      // paste interception in this state, so a well-behaved client never
      // hits this handler; an old/buggy one still can't accidentally
      // write a PNG to disk.
      if (settings.clipboardImagePasteEnabled === false) {
        return { ok: false, reason: "disabled" };
      }

      const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tif", ".tiff"]);

      // Electron 44 hands every clipboard entry over as a Blob keyed by MIME
      // type, so the raw byte reads below go through one read() + getType()
      // instead of the old synchronous readBuffer(format).
      async function readClipboardBytes(mimetype: string): Promise<Buffer | null> {
        try {
          const items = await clipboard.read();
          for (const item of items) {
            if (!item.types.includes(mimetype)) continue;
            const blob = await item.getType(mimetype);
            // getType() also resolves to a ClipboardBookmark for the bookmark
            // format — narrow so a non-Blob can't reach Buffer.from().
            if (!(blob instanceof Blob)) continue;
            return Buffer.from(await blob.arrayBuffer());
          }
        } catch {
          // Format unavailable or rejected by the platform — same as absent.
        }
        return null;
      }

      async function pathFromClipboard(): Promise<string | null> {
        try {
          if (process.platform === "win32") {
            const buf = await readClipboardBytes(osClipboardFormat("CF_HDROP"));
            if (!buf || buf.length < 20) return null;
            const offset = buf.readUInt32LE(0);
            const wide = buf.readUInt32LE(16) !== 0;
            const tail = buf.subarray(offset);
            const text = wide ? tail.toString("utf16le") : tail.toString("ascii");
            const first = text.split("\0").filter(Boolean)[0];
            return first || null;
          }
          if (process.platform === "darwin") {
            const buf = await readClipboardBytes(osClipboardFormat("public.file-url"));
            if (!buf || buf.length === 0) return null;
            const url = buf.toString("utf8").trim();
            if (!url.startsWith("file:")) return null;
            return fileURLToPath(new URL(url));
          }
          const buf = await readClipboardBytes(osClipboardFormat("text/uri-list"));
          if (!buf || buf.length === 0) return null;
          const first = buf
            .toString("utf8")
            .split("\n")
            .map((s) => s.trim())
            .find((s) => s && !s.startsWith("#"));
          if (!first || !first.startsWith("file:")) return null;
          return fileURLToPath(new URL(first));
        } catch {
          return null;
        }
      }

      const clipPath = await pathFromClipboard();
      if (clipPath) {
        const ext = path.extname(clipPath).toLowerCase();
        if (IMAGE_EXTS.has(ext)) {
          try {
            const s = await stat(clipPath);
            if (s.isFile()) {
              return { ok: true, path: clipPath, source: "clipboard-path" };
            }
          } catch {
            // Path was in the clipboard but the file is gone — fall through to bitmap save.
          }
        }
      }

      // The bitmap arrives as PNG bytes directly — 44 dropped readImage()
      // and with it the NativeImage round-trip the old toPNG() needed.
      const png = await readClipboardBytes("image/png");
      if (!png || png.length === 0) {
        return { ok: false, reason: "no-image" };
      }
      // Resolve the target directory. Honour `clipboardImagePasteDir` if
      // the user set it (with `~/` expansion for cross-platform comfort);
      // otherwise fall back to a sensible OS default — macOS users expect
      // screenshots on Desktop, Windows/Linux on Pictures/Screenshots.
      const configured =
        typeof settings.clipboardImagePasteDir === "string" ? settings.clipboardImagePasteDir.trim() : "";
      function osDefaultDir(): string {
        if (process.platform === "darwin") return path.join(homedir(), "Desktop");
        return path.join(homedir(), "Pictures", "Screenshots");
      }
      function expandHome(p: string): string {
        if (p === "~") return homedir();
        if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(homedir(), p.slice(2));
        return p;
      }
      const dir = configured ? expandHome(configured) : osDefaultDir();
      try {
        await mkdir(dir, { recursive: true });
      } catch (err) {
        return { ok: false, reason: `mkdir-failed:${(err as Error)?.message || "unknown"}` };
      }
      // ISO-ish timestamp, filename-safe (no colons/dots).
      const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const dest = path.join(dir, `strideterm-${ts}.png`);
      try {
        await writeFile(dest, png);
      } catch (err) {
        return { ok: false, reason: `write-failed:${(err as Error)?.message || "unknown"}` };
      }
      return { ok: true, path: dest, source: "saved" };
    }),
  );
  handle("file:open-in-editor", async (event, payload) =>
    withOperationPromise({ opId: "file:open-in-editor" }, async () => {
      const { absPath, editor } = payload || {};
      if (typeof absPath !== "string" || !absPath) return { ok: false, error: "Missing absPath" };
      // Defense in depth: even though this handler is renderer-only (the
      // remote-server stub returns 501), don't make it a free-form
      // command-execution primitive if the renderer is ever XSS'd. Allow
      // only bare command names — no path separators, no quotes, no shell
      // metacharacters that would let an attacker craft `editor=sh -c ...`.
      const rawEditor = typeof editor === "string" ? editor.trim() : "";
      let editorCmd = "";
      if (rawEditor) {
        if (!/^[A-Za-z0-9_+.-]+$/.test(rawEditor)) {
          return { ok: false, error: "Editor command must be a single bare program name (PATH-resolved)" };
        }
        editorCmd = rawEditor;
      }
      const { spawn } = await import("node:child_process");
      try {
        if (editorCmd) {
          // Passing the path as an argument to the user's own editor never
          // runs it, so this branch needs no confirmation.
          spawn(editorCmd, [absPath], { detached: true, stdio: "ignore" }).unref();
        } else {
          // Fallback: open with OS default application — same confirmation as
          // terminal path links, so Files can't be used to sidestep it.
          if (isRiskyExecutable(absPath)) {
            const choice = await confirmRiskyOpen(event, absPath);
            if (choice === "cancel") return { ok: true };
            if (choice === "reveal") {
              shell.showItemInFolder(absPath);
              return { ok: true };
            }
          }
          await shell.openPath(absPath);
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    }),
  );
  handle("file:info", async (_event, payload) =>
    withOperationPromise({ opId: "file:info" }, async () => {
      const p = validateIpc(fileReadSchema, payload, "file:info");
      return fm.getFileInfo(p.rootPath, p.relativePath);
    }),
  );
  handle("file:git-status", async (_event, payload) =>
    withOperationPromise({ opId: "file:git-status" }, async () => {
      const p = validateIpc(fileGitStatusSchema, payload, "file:git-status");
      return fm.getGitFileStatus(p.rootPath, { includeIgnored: !!p.includeIgnored });
    }),
  );
  handle("file:git-refs", async (_event, payload) =>
    withOperationPromise({ opId: "file:git-refs" }, async () => {
      const p = validateIpc(fileGitRefsSchema, payload, "file:git-refs");
      return fm.getGitRefs(p.rootPath, p.relativePath || "");
    }),
  );
  handle("file:git-diff", async (_event, payload) =>
    withOperationPromise({ opId: "file:git-diff" }, async () => {
      const p = validateIpc(fileGitDiffSchema, payload, "file:git-diff");
      return fm.computeFileDiff(p.rootPath, p.relativePath, {
        source: p.source,
        revisionRef: p.revisionRef || "",
        baseRef: p.baseRef || "",
        targetRef: p.targetRef || "",
        basePath: p.basePath,
      });
    }),
  );

  handle("file:commit-files", async (_event, payload) =>
    withOperationPromise({ opId: "file:commit-files" }, async () => {
      const p = validateIpc(fileCommitFilesSchema, payload, "file:commit-files");
      return fm.getCommitFiles(p.rootPath, p.hash);
    }),
  );

  handle("file:commit-diff", async (_event, payload) =>
    withOperationPromise({ opId: "file:commit-diff" }, async () => {
      const p = validateIpc(fileCommitDiffSchema, payload, "file:commit-diff");
      return fm.computeCommitFileDiff(p.rootPath, p.relativePath, p.hash);
    }),
  );

  handle("dialog:browse-directory", async (event, defaultPath) =>
    withOperationPromise({ opId: "dialog:browse-directory" }, async () => {
      const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await dialog.showOpenDialog(win as any, {
        properties: ["openDirectory"],
        defaultPath: defaultPath || undefined,
      });
      return result.canceled ? null : result.filePaths[0] || null;
    }),
  );

  // Native picker for upload sources (files and / or folders, several at once). Desktop only: the user chose
  // the paths themselves, so they are not subject to the workspace-root allow-list.
  handle("dialog:browse-paths", async (event, options) =>
    withOperationPromise({ opId: "dialog:browse-paths" }, async () => {
      const input = validateIpc(browsePathsSchema, options ?? {}, "dialog:browse-paths");
      const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();
      const properties: Array<"openFile" | "openDirectory" | "multiSelections"> = ["multiSelections"];
      if (input.files !== false) properties.push("openFile");
      if (input.directories === true) properties.push("openDirectory");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await dialog.showOpenDialog(win as any, {
        title: input.title,
        properties,
        defaultPath: input.defaultPath || undefined,
      });
      return result.canceled ? [] : result.filePaths;
    }),
  );

  handle(
    "dialog:browse-file",
    async (event, options: { defaultPath?: string; filters?: Electron.FileFilter[]; readContent?: boolean } = {}) =>
      withOperationPromise({ opId: "dialog:browse-file" }, async () => {
        const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const result = await dialog.showOpenDialog(win as any, {
          properties: ["openFile"],
          defaultPath: options.defaultPath || undefined,
          filters: options.filters || [],
        });
        const filePath = result.canceled ? null : result.filePaths[0] || null;
        // When the caller asks for the content, read it here. The user picked
        // the file via the native dialog, so it is intentionally NOT subject to
        // the workspace-root allow-list that gates file:read (a patch is
        // commonly opened from Downloads, outside any workspace).
        if (filePath && options.readContent) {
          const content = await readFile(filePath, "utf8");
          return { path: filePath, content };
        }
        return filePath;
      }),
  );

  handle(
    "dialog:save-file",
    async (event, options: { defaultPath?: string; filters?: Electron.FileFilter[]; content?: string } = {}) =>
      withOperationPromise({ opId: "dialog:save-file" }, async () => {
        const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const result = await dialog.showSaveDialog(win as any, {
          defaultPath: options.defaultPath || undefined,
          filters: options.filters || [],
        });
        if (result.canceled || !result.filePath) return null;
        // When the caller supplies `content`, write it to the chosen path here.
        // The user explicitly picked this destination via the native dialog, so
        // it is intentionally NOT subject to the workspace-root allow-list that
        // gates file:write (the patch is commonly saved to Downloads).
        if (typeof options.content === "string") {
          await writeFile(result.filePath, options.content, "utf8");
        }
        return result.filePath;
      }),
  );
}
