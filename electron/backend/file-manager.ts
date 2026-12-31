/// <reference types="node" />
import { searchFiles } from "./file-search.js";
import type { FileContentSearch, FileSearch } from "./ipc-schemas.js";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fileChangedOnDiskMessage } from "../shared/file-conflict.js";
import { ClientRequestError } from "./shared/client-request-error.js";
import { FILE_DOWNLOAD_MAX_BYTES, type FileReadChunkResult } from "../shared/file-download.js";
import { FILE_UPLOAD_CHUNK_BYTES, type FileUploadRequest, type FileUploadResult } from "../shared/file-upload.js";
import {
  assertRealPathInside,
  grantedDrive,
  isCanonicalPathAllowed,
  isSensitivePath,
  safePath,
} from "./file-manager-paths.js";

export {
  allowedRootsForProfile,
  isLocalDriveRoot,
  isSensitivePath,
  resolveWorkspaceAbsPath,
  setAllowedRootsResolver,
  withCallerProfile,
  withCommanderFolder,
} from "./file-manager-paths.js";
export {
  computeCommitFileDiff,
  computeFileDiff,
  computeStashFileDiff,
  getCommitFiles,
  getGitFileStatus,
  getGitRefs,
  readFileAtRevision,
  readWorkingFile,
} from "./file-manager-git.js";

const TEXT_PREVIEW_MAX = 256 * 1024; // 256 KB
const BINARY_SNIFF_SIZE = 8192;
const MAX_ENTRIES = 1000;

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".svg", ".webp", ".avif"]);
const NATIVE_IMAGE_TYPES = new Map([
  [".heic", "image/heic"],
  [".heif", "image/heif"],
  [".tif", "image/tiff"],
  [".tiff", "image/tiff"],
]);
const QUICK_IMAGE_MAX_INLINE_BYTES = 2 * 1024 * 1024;
const QUICK_IMAGE_LOCAL_THRESHOLD = 512 * 1024;

interface QuickImagePreviewOptions {
  allowFileUrl?: boolean;
  thumbnail?: (absolutePath: string) => Promise<{ bytes: Buffer; mimeType: string } | null>;
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface FileEntry {
  name: string;
  relativePath: string;
  kind: "file" | "directory" | "symlink";
  extension: string;
  size: number;
  modifiedAt: string;
  hasChildren: boolean;
  isHidden: boolean;
}

interface FilePreviewResult {
  kind: "text" | "binary" | "image" | "directory" | "empty";
  mimeType: string | null;
  content: string | null;
  truncated: boolean;
  size: number;
  encoding: string | null;
  imageSrc: string | null;
}

interface FileContentResult {
  content: string;
  size: number;
  encoding: string;
  mtimeMs?: number;
}

interface WriteResult {
  ok: boolean;
  size: number;
  mtimeMs: number;
}

interface EntryResult {
  entry: FileEntry;
}

interface FileInfoResult {
  stat: {
    size: number;
    modifiedAt: string;
    createdAt: string;
    isDirectory: boolean;
    isFile: boolean;
    isSymlink: boolean;
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toRelative(rootPath: string, absolutePath: string): string {
  return path.relative(rootPath, absolutePath).replace(/\\/g, "/");
}

function isHiddenEntry(name: string): boolean {
  return name.startsWith(".");
}

async function statEntry(fullPath: string, rootPath: string): Promise<FileEntry> {
  const stat = await fs.stat(fullPath);
  const name = path.basename(fullPath);
  const ext = path.extname(name).toLowerCase();
  const relativePath = toRelative(rootPath, fullPath);

  let hasChildren = false;
  if (stat.isDirectory()) {
    try {
      const entries = await fs.readdir(fullPath, { withFileTypes: true });
      hasChildren = entries.some((e) => e.isDirectory());
    } catch {
      hasChildren = false;
    }
  }

  const lstat = await fs.lstat(fullPath);
  const kind: "file" | "directory" | "symlink" = lstat.isSymbolicLink()
    ? "symlink"
    : stat.isDirectory()
      ? "directory"
      : "file";

  return {
    name,
    relativePath,
    kind,
    extension: stat.isDirectory() ? "" : ext,
    size: stat.isDirectory() ? 0 : stat.size,
    modifiedAt: stat.mtime.toISOString(),
    hasChildren,
    isHidden: isHiddenEntry(name),
  };
}

function looksLikeBinary(buffer: Buffer): boolean {
  for (let i = 0; i < Math.min(buffer.length, BINARY_SNIFF_SIZE); i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function guessMimeType(ext: string): string {
  const map: Record<string, string> = {
    ".html": "text/html",
    ".htm": "text/html",
    ".css": "text/css",
    ".js": "application/javascript",
    ".mjs": "application/javascript",
    ".json": "application/json",
    ".xml": "text/xml",
    ".md": "text/markdown",
    ".txt": "text/plain",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".bmp": "image/bmp",
    ".ico": "image/x-icon",
  };
  return map[ext] || "text/plain";
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function searchWorkspaceFiles(owner: string, request: FileSearch) {
  const root = safePath(request.rootPath, "");
  return searchFiles(owner, root, request, (folder) => assertRealPathInside(root, folder));
}

const contentSearches = new Map<string, AbortController>();
const CONTENT_SEARCH_TIMEOUT_MS = 30_000;
const CONTENT_SEARCH_LIMIT = 500;
export function cancelFileContentSearch(owner: string) {
  contentSearches.get(owner)?.abort();
}

export async function searchWorkspaceFileContents(owner: string, request: FileContentSearch) {
  const root = safePath(request.rootPath, "");
  contentSearches.get(owner)?.abort();
  const controller = new AbortController();
  contentSearches.set(owner, controller);
  try {
    await assertRealPathInside(root, root);
  } catch (error) {
    if (contentSearches.get(owner) === controller) contentSearches.delete(owner);
    throw error;
  }
  const glob = request.glob?.trim().replace(/\\/g, "/") || "";
  const args = [
    "--json",
    "--no-heading",
    "--color",
    "never",
    "--no-config",
    "--hidden",
    "--no-follow",
    "--max-columns",
    "4096",
    "--max-columns-preview",
    ...[".git", "node_modules", ".venv", "dist", "build", "target", "coverage", ".next"].flatMap((name) => [
      "-g",
      `!${name}/**`,
      "-g",
      `!**/${name}/**`,
    ]),
  ];
  if (request.caseSensitive) args.push("--case-sensitive");
  else args.push("--ignore-case");
  if (!request.regex) args.push("--fixed-strings");
  args.push("--", request.query, root);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn("rg", args, { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    contentSearches.delete(owner);
    throw new Error("Could not start ripgrep for file content search.");
  }
  if (!child.stdout) {
    contentSearches.delete(owner);
    child.kill();
    throw new Error("Ripgrep could not start the file content search.");
  }
  const results: Array<{ path: string; line: number; preview: string }> = [];
  let partial = false;
  let skippedLargeLine = false;
  let discarding = false;
  const maxRecord = 64 * 1024;
  let rest = "";
  child.stdout.setEncoding("utf8");
  const timer = setTimeout(() => {
    partial = true;
    child.kill();
  }, CONTENT_SEARCH_TIMEOUT_MS);
  const onAbort = () => child.kill();
  controller.signal.addEventListener("abort", onAbort, { once: true });
  const closed = new Promise<{ code: number | null; error?: Error }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, error }));
    child.once("close", (code) => resolve({ code }));
  });
  if (controller.signal.aborted) child.kill();
  try {
    for await (const part of child.stdout) {
      if (controller.signal.aborted) break;
      // rg --json can emit entire minified lines regardless of --max-columns.
      // Discard one oversized record and keep later matches usable.
      const chunk = String(part);
      if (discarding) {
        const end = chunk.indexOf("\n");
        if (end < 0) continue;
        rest = chunk.slice(end + 1);
        discarding = false;
      } else rest += chunk;
      let newline: number;
      while ((newline = rest.indexOf("\n")) >= 0) {
        const line = rest.slice(0, newline);
        rest = rest.slice(newline + 1);
        if (!line) continue;
        if (line.length > maxRecord) {
          skippedLargeLine = true;
          continue;
        }
        let record: {
          type?: string;
          data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } };
        };
        try {
          record = JSON.parse(line);
        } catch {
          throw new Error("Ripgrep returned an invalid search result.");
        }
        if (record.type !== "match" || !record.data?.path?.text || !record.data.line_number) continue;
        const relative = path.relative(root, record.data.path.text).split(path.sep).join("/");
        const globPath = glob.includes("/") ? relative : path.posix.basename(relative);
        if (
          !relative ||
          relative.startsWith("../") ||
          relative === ".." ||
          relative.startsWith("/") ||
          (glob && !path.posix.matchesGlob(globPath, glob))
        )
          continue;
        if (results.length === CONTENT_SEARCH_LIMIT) {
          partial = true;
          child.kill();
          break;
        }
        results.push({
          path: relative,
          line: record.data.line_number,
          preview: (record.data.lines?.text ?? "").trimEnd().slice(0, 500),
        });
      }
      if (rest.length > maxRecord) {
        discarding = true;
        skippedLargeLine = true;
        rest = "";
      }
      if (partial) break;
    }
    const outcome = await closed;
    if (outcome.error?.message.includes("ENOENT"))
      throw new Error("Ripgrep is not installed or is unavailable on PATH.");
    if (outcome.error) throw new Error("Could not start ripgrep for file content search.");
    if (controller.signal.aborted) return { matches: [], partial: false };
    if (!partial && outcome.code === 2)
      throw new Error("Invalid regular expression or ripgrep could not complete the file content search.");
    if (!partial && outcome.code !== 0 && outcome.code !== 1)
      throw new Error("Ripgrep could not complete the file content search.");
    return { matches: results, partial: partial || skippedLargeLine };
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener("abort", onAbort);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    if (contentSearches.get(owner) === controller) contentSearches.delete(owner);
  }
}

export async function listDirectory(
  rootPath: string,
  relativePath: string,
): Promise<{ entries: FileEntry[]; path: string; truncated: boolean }> {
  const absDir = safePath(rootPath, relativePath);
  // Only listing may address the drive itself. Mutation checks still refuse
  // the root (including empty or normalized-to-root relative paths).
  if (!grantedDrive(absDir)) await assertRealPathInside(rootPath, absDir);
  const dirents = await fs.readdir(absDir, { withFileTypes: true });
  const root = path.resolve(rootPath);

  const entries: FileEntry[] = [];
  for (const dirent of dirents.slice(0, MAX_ENTRIES)) {
    const fullPath = path.join(absDir, dirent.name);

    if (grantedDrive(root) && isSensitivePath(fullPath)) continue;
    // Resolve symlinks — skip if they escape root
    if (dirent.isSymbolicLink()) {
      try {
        const real = await fs.realpath(fullPath);
        if (grantedDrive(root) && isSensitivePath(real)) continue;
        const normalizedRoot = root.endsWith(path.sep) ? root : root + path.sep;
        if (real !== root && !real.startsWith(normalizedRoot)) continue;
      } catch {
        continue;
      }
    }

    try {
      entries.push(await statEntry(fullPath, root));
    } catch {
      // Skip entries we can't stat (permission denied, etc.)
    }
  }

  return {
    entries,
    truncated: dirents.length > MAX_ENTRIES,
    path: toRelative(root, absDir),
  };
}

export async function getDirectoryTree(
  rootPath: string,
  relativePath: string,
): Promise<{ entries: FileEntry[]; path: string }> {
  return listDirectory(rootPath, relativePath);
}

export async function desktopImageThumbnail(absolutePath: string): Promise<{ bytes: Buffer; mimeType: string } | null> {
  if (!process.versions.electron || (process.platform !== "darwin" && process.platform !== "win32")) return null;
  const { nativeImage } = await import("electron");
  const thumbnail = await nativeImage.createThumbnailFromPath(absolutePath, { width: 720, height: 720 });
  if (thumbnail.isEmpty()) return null;
  const { width, height } = thumbnail.getSize();
  const image =
    width > 720 || height > 720 ? thumbnail.resize(width >= height ? { width: 720 } : { height: 720 }) : thumbnail;
  if (/\.(?:jpe?g|hei[cf])$/i.test(absolutePath)) {
    return { bytes: image.toJPEG(82), mimeType: "image/jpeg" };
  }
  return { bytes: image.toPNG(), mimeType: "image/png" };
}

function imageDataUrl(bytes: Buffer, mimeType: string): string {
  return `data:${mimeType};base64,${bytes.toString("base64")}`;
}

async function quickImageSource(
  absolutePath: string,
  size: number,
  mtimeMs: number,
  mimeType: string,
  browserSupported: boolean,
  options: QuickImagePreviewOptions,
): Promise<{ imageSrc: string | null; mimeType: string }> {
  const localUrl = () => {
    const url = pathToFileURL(absolutePath);
    url.searchParams.set("mtime", String(mtimeMs));
    return { imageSrc: url.href, mimeType };
  };
  if (options.allowFileUrl && browserSupported && size <= 8 * 1024 * 1024) return localUrl();

  if (options.thumbnail && (!browserSupported || size > QUICK_IMAGE_LOCAL_THRESHOLD)) {
    const thumbnail = await options.thumbnail(absolutePath).catch(() => null);
    if (thumbnail && thumbnail.bytes.length && thumbnail.bytes.length <= QUICK_IMAGE_MAX_INLINE_BYTES) {
      return { imageSrc: imageDataUrl(thumbnail.bytes, thumbnail.mimeType), mimeType: thumbnail.mimeType };
    }
  }

  if (options.allowFileUrl && browserSupported) return localUrl();
  if (browserSupported && size <= QUICK_IMAGE_MAX_INLINE_BYTES) {
    const file = await fs.open(absolutePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    try {
      const current = await file.stat();
      if (current.isFile() && current.size <= QUICK_IMAGE_MAX_INLINE_BYTES) {
        const bytes = Buffer.alloc(current.size);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        return { imageSrc: imageDataUrl(bytes.subarray(0, offset), mimeType), mimeType };
      }
    } finally {
      await file.close();
    }
  }
  return { imageSrc: null, mimeType };
}

export async function readFilePreview(
  rootPath: string,
  relativePath: string,
  quickImage?: QuickImagePreviewOptions,
): Promise<FilePreviewResult> {
  const absFile = safePath(rootPath, relativePath);
  await assertRealPathInside(rootPath, absFile);
  const stat = await fs.stat(absFile);

  if (stat.isDirectory()) {
    return {
      kind: "directory",
      mimeType: null,
      content: null,
      truncated: false,
      size: 0,
      encoding: null,
      imageSrc: null,
    };
  }

  if (stat.size === 0) {
    return { kind: "empty", mimeType: null, content: "", truncated: false, size: 0, encoding: null, imageSrc: null };
  }

  const ext = path.extname(absFile).toLowerCase();

  const browserImage = IMAGE_EXTENSIONS.has(ext);
  const nativeImageType = quickImage ? NATIVE_IMAGE_TYPES.get(ext) : undefined;
  if (stat.isFile() && (browserImage || nativeImageType)) {
    const mimeType = nativeImageType ?? guessMimeType(ext);
    let source: { imageSrc: string | null; mimeType: string } = { imageSrc: pathToFileURL(absFile).href, mimeType };
    if (quickImage) {
      const canonical = await fs.realpath(absFile);
      if (isSensitivePath(canonical) || !(await isCanonicalPathAllowed(canonical))) {
        throw new Error("Symlink escape blocked");
      }
      source = await quickImageSource(canonical, stat.size, stat.mtimeMs, mimeType, browserImage, quickImage);
    }
    return {
      kind: "image",
      ...source,
      content: null,
      truncated: source.imageSrc === null,
      size: stat.size,
      encoding: null,
    };
  }

  // Read first chunk to detect binary
  const fd = await fs.open(absFile, "r");
  try {
    const sniffBuffer = Buffer.alloc(Math.min(BINARY_SNIFF_SIZE, stat.size));
    await fd.read(sniffBuffer, 0, sniffBuffer.length, 0);

    if (looksLikeBinary(sniffBuffer)) {
      return {
        kind: "binary",
        mimeType: "application/octet-stream",
        content: null,
        truncated: false,
        size: stat.size,
        encoding: null,
        imageSrc: null,
      };
    }
  } finally {
    await fd.close();
  }

  // Text file — read up to limit
  const truncated = stat.size > TEXT_PREVIEW_MAX;
  let content: string;
  if (truncated) {
    const fd2 = await fs.open(absFile, "r");
    try {
      const buf = Buffer.alloc(TEXT_PREVIEW_MAX);
      await fd2.read(buf, 0, TEXT_PREVIEW_MAX, 0);
      content = buf.toString("utf-8");
    } finally {
      await fd2.close();
    }
  } else {
    content = await fs.readFile(absFile, "utf-8");
  }

  return {
    kind: "text",
    mimeType: guessMimeType(ext),
    content,
    truncated,
    size: stat.size,
    encoding: "utf-8",
    imageSrc: null,
  };
}

export async function readFileChunk(
  rootPath: string,
  relativePath: string,
  offset: number,
  length: number,
): Promise<FileReadChunkResult> {
  const absFile = safePath(rootPath, relativePath);
  await assertRealPathInside(rootPath, absFile);
  const canonical = await fs.realpath(absFile);
  if (isSensitivePath(canonical) || !(await isCanonicalPathAllowed(canonical))) {
    throw new Error("Symlink escape blocked");
  }
  const handle = await fs.open(canonical, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Only a file can be copied.");
    if (info.size > FILE_DOWNLOAD_MAX_BYTES) throw new Error("The file is larger than 1 GiB.");
    const buffer = Buffer.alloc(Math.max(0, Math.min(length, info.size - offset)));
    const { bytesRead } = buffer.length ? await handle.read(buffer, 0, buffer.length, offset) : { bytesRead: 0 };
    return {
      data: buffer.subarray(0, bytesRead).toString("base64"),
      size: info.size,
      eof: offset + bytesRead >= info.size,
    };
  } finally {
    await handle.close();
  }
}

export async function readFileContent(rootPath: string, relativePath: string): Promise<FileContentResult> {
  const absFile = safePath(rootPath, relativePath);
  await assertRealPathInside(rootPath, absFile);
  let content: string;
  let mtimeMs: number;
  try {
    const fd = await fs.open(absFile, "r");
    try {
      mtimeMs = (await fd.stat()).mtimeMs;
      content = await fd.readFile("utf-8");
    } finally {
      await fd.close();
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const normalizedRelativePath = relativePath.replace(/\\/g, "/");
    if (code === "ENOENT" && /^\.strideterm\/tasks\/[^/]+\/TASK_LOG\.jsonl$/.test(normalizedRelativePath)) {
      return { content: "", size: 0, encoding: "utf-8" };
    }
    throw err;
  }
  return { content, size: Buffer.byteLength(content, "utf-8"), encoding: "utf-8", mtimeMs };
}

/**
 * `expectedMtimeMs` is compared exactly: it is always a value this same module returned for the
 * same file, so no clock or rounding differs between the two sides, and coarse-mtime filesystems
 * hand back the same coarse value both times.
 */
export async function writeFileContent(
  rootPath: string,
  relativePath: string,
  content: string,
  expectedMtimeMs?: number,
): Promise<WriteResult> {
  const absFile = safePath(rootPath, relativePath);
  await assertRealPathInside(rootPath, absFile);
  if (expectedMtimeMs !== undefined) {
    let current: number | null;
    try {
      current = (await fs.stat(absFile)).mtimeMs;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      current = null;
    }
    if (current !== expectedMtimeMs) throw new Error(fileChangedOnDiskMessage(relativePath, current === null));
  }
  await fs.writeFile(absFile, content, "utf-8");
  const stat = await fs.stat(absFile);
  return { ok: true, size: stat.size, mtimeMs: stat.mtimeMs };
}

interface PendingUpload {
  rootPath: string;
  logicalTarget: string;
  target: string;
  staging: string;
  stagedFile: string;
  file: Awaited<ReturnType<typeof fs.open>>;
  size: number;
  offset: number;
  busy: boolean;
  timeout?: ReturnType<typeof setTimeout>;
}

const pendingUploads = new Map<string, PendingUpload>();
const UPLOAD_IDLE_MS = 5 * 60 * 1000;
const MAX_PENDING_UPLOADS = 16;
let startingUploads = 0;

async function discardUpload(transferId: string, upload: PendingUpload): Promise<void> {
  clearTimeout(upload.timeout);
  pendingUploads.delete(transferId);
  try {
    await upload.file.close();
  } finally {
    await fs.rm(upload.stagedFile, { force: true });
    await fs.rmdir(upload.staging);
  }
}

function scheduleUploadCleanup(transferId: string, upload: PendingUpload): void {
  upload.timeout = setTimeout(() => {
    void discardUpload(transferId, upload).catch(() => undefined);
  }, UPLOAD_IDLE_MS);
  upload.timeout.unref();
}

// Both operations create a single entry in an existing folder. Check the real parent
// against the profile's roots even when the caller supplied a symlink as rootPath.
async function newChildPaths(rootPath: string, parentPath: string, name: string, kind: "file" | "folder") {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    /[\\/:*?"<>|]/.test(name) ||
    [...name].some((character) => character.charCodeAt(0) < 32) ||
    /[. ]$/.test(name) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)
  ) {
    if (kind === "folder") throw new ClientRequestError("Enter a single valid folder name.");
    throw new Error("Invalid upload file name.");
  }
  const logicalDir = safePath(rootPath, parentPath);
  const logicalTarget = path.join(logicalDir, name);
  await assertRealPathInside(rootPath, logicalTarget);
  const directory = await fs.realpath(logicalDir);
  const target = path.join(directory, name);
  if (!(await isCanonicalPathAllowed(directory))) throw new Error("Symlink escape blocked");
  await assertRealPathInside(rootPath, target);
  return { logicalTarget, directory, target };
}

async function beginUpload(request: Extract<FileUploadRequest, { action: "begin" }>): Promise<FileUploadResult> {
  const { rootPath, parentPath, name, size } = request;
  const { logicalTarget, directory, target } = await newChildPaths(rootPath, parentPath, name, "file");
  try {
    await fs.lstat(target);
    throw new Error("A file or folder with that name already exists.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (pendingUploads.size + startingUploads >= MAX_PENDING_UPLOADS) {
    throw new Error("Too many active file uploads. Try again shortly.");
  }
  startingUploads += 1;
  let staging: string | undefined;
  try {
    const transferId = randomUUID();
    staging = await fs.mkdtemp(path.join(directory, ".strideterm-upload-"));
    const stagedFile = path.join(staging, transferId);
    const file = await fs.open(stagedFile, "wx");
    const upload = { rootPath, logicalTarget, target, staging, stagedFile, file, size, offset: 0, busy: false };
    pendingUploads.set(transferId, upload);
    scheduleUploadCleanup(transferId, upload);
    return { transferId };
  } catch (error) {
    if (staging) await fs.rmdir(staging);
    throw error;
  } finally {
    startingUploads -= 1;
  }
}

export async function uploadFile(request: FileUploadRequest): Promise<FileUploadResult> {
  if (request.action === "begin") return beginUpload(request);
  const { transferId, rootPath } = request;
  safePath(rootPath, "");
  const upload = pendingUploads.get(transferId);
  if (!upload || upload.rootPath !== rootPath) {
    if (request.action === "cancel") return { ok: true };
    throw new Error("The upload has expired or was cancelled.");
  }
  if (upload.busy) throw new Error("The upload is already processing a request.");
  upload.busy = true;
  clearTimeout(upload.timeout);
  try {
    if (request.action === "chunk") {
      const content = Buffer.from(request.data, "base64");
      if (!content.length || content.length > FILE_UPLOAD_CHUNK_BYTES || content.toString("base64") !== request.data) {
        throw new Error("Invalid upload data.");
      }
      if (request.offset !== upload.offset || upload.offset + content.length > upload.size) {
        throw new Error("Unexpected upload offset or size.");
      }
      const { bytesWritten } = await upload.file.write(content, 0, content.length, upload.offset);
      if (bytesWritten !== content.length) throw new Error("Could not write the complete upload chunk.");
      upload.offset += bytesWritten;
      return { ok: true };
    }
    if (request.action === "finish") {
      if (upload.offset !== upload.size) throw new Error("The upload is incomplete.");
      await assertRealPathInside(rootPath, upload.logicalTarget);
      const directory = await fs.realpath(path.dirname(upload.logicalTarget));
      if (directory !== path.dirname(upload.target)) throw new Error("The upload destination changed.");
      if (!(await isCanonicalPathAllowed(directory))) throw new Error("Symlink escape blocked");
      await assertRealPathInside(rootPath, upload.target);
      await upload.file.close();
      // Publish all bytes at once. A hard link fails atomically if the name is already in use.
      try {
        await fs.link(upload.stagedFile, upload.target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new Error("A file or folder with that name already exists.", { cause: error });
        }
        throw error;
      }
    }
    await discardUpload(transferId, upload);
    return { ok: true };
  } catch (error) {
    if (pendingUploads.has(transferId)) await discardUpload(transferId, upload);
    throw error;
  } finally {
    if (pendingUploads.has(transferId)) {
      upload.busy = false;
      scheduleUploadCleanup(transferId, upload);
    }
  }
}

export async function createFile(rootPath: string, parentPath: string, name: string): Promise<EntryResult> {
  const absDir = safePath(rootPath, parentPath);
  const absFile = path.join(absDir, name);
  safePath(rootPath, path.relative(path.resolve(rootPath), absFile));
  await assertRealPathInside(rootPath, absFile);
  await fs.writeFile(absFile, "", { encoding: "utf-8", flag: "wx" });
  return { entry: await statEntry(absFile, path.resolve(rootPath)) };
}

export async function createDirectory(rootPath: string, parentPath: string, name: string): Promise<EntryResult> {
  const absDir = safePath(rootPath, parentPath);
  const absNew = path.join(absDir, name);
  safePath(rootPath, path.relative(path.resolve(rootPath), absNew));
  await assertRealPathInside(rootPath, absNew);
  await fs.mkdir(absNew, { recursive: true });
  return { entry: await statEntry(absNew, path.resolve(rootPath)) };
}

export async function createMobileDirectory(rootPath: string, parentPath: string, name: string): Promise<EntryResult> {
  const { logicalTarget, target } = await newChildPaths(rootPath, parentPath, name, "folder");
  try {
    await fs.mkdir(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new ClientRequestError("A file or folder with that name already exists.", 409);
    }
    throw error;
  }
  const entry = await statEntry(target, path.dirname(target));
  return { entry: { ...entry, relativePath: toRelative(rootPath, logicalTarget) } };
}

function childPath(rootPath: string, relativePath: string): string {
  const target = safePath(rootPath, relativePath);
  if (target === path.resolve(rootPath)) throw new ClientRequestError("Choose an item inside the workspace.");
  return target;
}

export async function renameEntry(rootPath: string, relativePath: string, newName: string): Promise<EntryResult> {
  const absOld = childPath(rootPath, relativePath);
  if (!newName || newName === "." || newName === ".." || /[\\/]/.test(newName))
    throw new ClientRequestError("Enter a single file or folder name.");
  const absNew = path.join(path.dirname(absOld), newName);
  safePath(rootPath, path.relative(path.resolve(rootPath), absNew));
  await assertRealPathInside(rootPath, absOld);
  await assertRealPathInside(rootPath, absNew);
  await fs.rename(absOld, absNew);
  return { entry: await statEntry(absNew, path.resolve(rootPath)) };
}

export async function deleteEntry(rootPath: string, relativePath: string): Promise<{ ok: boolean }> {
  const absTarget = childPath(rootPath, relativePath);
  await assertRealPathInside(rootPath, absTarget);
  const stat = await fs.stat(absTarget);
  if (stat.isDirectory()) {
    await fs.rm(absTarget, { recursive: true, force: true });
  } else {
    await fs.unlink(absTarget);
  }
  return { ok: true };
}

/**
 * Append a workspace-relative path to the root .gitignore. Entries are
 * anchored with a leading "/" so they match only the clicked path (a bare
 * "logs" would also ignore every nested "logs" directory); directories get a
 * trailing "/" so the pattern can't swallow a same-named file. No-op when an
 * identical entry already exists; creates .gitignore when missing.
 */
export async function addToGitignore(
  rootPath: string,
  relativePath: string,
  isDirectory = false,
): Promise<{ ok: boolean; entry: string; added: boolean }> {
  // Path-traversal validation only — the target itself may already be
  // deleted from disk (ignoring a path that's gone is harmless).
  const absTarget = safePath(rootPath, relativePath);
  await assertRealPathInside(rootPath, absTarget);
  const normalized = relativePath
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/^\/+|\/+$/g, "");
  if (absTarget === path.resolve(rootPath) || !normalized || normalized === ".")
    throw new Error("Cannot add the workspace root to .gitignore");
  if (/[\r\n]/.test(normalized)) throw new ClientRequestError("Cannot ignore a path containing a line break.");
  const entry = `/${normalized}${isDirectory ? "/" : ""}`;
  const gitignorePath = path.join(path.resolve(rootPath), ".gitignore");
  await assertRealPathInside(rootPath, gitignorePath);
  let existing = "";
  try {
    existing = await fs.readFile(gitignorePath, "utf8");
  } catch {
    // No .gitignore yet — appendFile below creates it.
  }
  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes(entry)) return { ok: true, entry, added: false };
  const needsNewline = existing.length > 0 && !existing.endsWith("\n");
  await fs.appendFile(gitignorePath, `${needsNewline ? "\n" : ""}${entry}\n`, "utf8");
  return { ok: true, entry, added: true };
}

export async function moveEntry(rootPath: string, fromPath: string, toPath: string): Promise<EntryResult> {
  const absFrom = childPath(rootPath, fromPath);
  const absTo = childPath(rootPath, toPath);
  await assertRealPathInside(rootPath, absFrom);
  await assertRealPathInside(rootPath, absTo);
  if (absFrom === absTo) {
    throw new Error(`Source and destination are the same: ${path.basename(absTo)}`);
  }
  if (await pathExists(absTo)) {
    throw new Error(`Destination already exists: ${path.basename(absTo)}`);
  }
  await fs.rename(absFrom, absTo);
  return { entry: await statEntry(absTo, path.resolve(rootPath)) };
}

export async function copyEntry(rootPath: string, fromPath: string, toPath: string): Promise<EntryResult> {
  const absFrom = childPath(rootPath, fromPath);
  let absTo = childPath(rootPath, toPath);
  await assertRealPathInside(rootPath, absFrom);
  // Same-directory paste (the GUI Ctrl+C → Ctrl+V) lands on the source's
  // own path or an existing sibling. Auto-rename to "<name> (copy).<ext>",
  // "<name> (copy 2).<ext>", … so the user gets the system file-manager UX
  // instead of either a silent no-op or an overwrite.
  if (absFrom === absTo || (await pathExists(absTo))) {
    const destDir = path.dirname(absTo);
    const newName = await findAvailableCopyName(destDir, path.basename(absTo));
    absTo = path.join(destDir, newName);
  }
  await assertRealPathInside(rootPath, absTo);
  const stat = await fs.stat(absFrom);
  if (stat.isDirectory()) {
    // errorOnExist + force:false: belt-and-braces against a TOCTOU between
    // pathExists() above and fs.cp here. Without it fs.cp silently merges
    // into an existing directory, which would surprise the user.
    await fs.cp(absFrom, absTo, { recursive: true, force: false, errorOnExist: true });
  } else {
    // COPYFILE_EXCL fails fast if the destination materialised after our
    // existence check — better than silently overwriting another file.
    await fs.copyFile(absFrom, absTo, fsConstants.COPYFILE_EXCL);
  }
  return { entry: await statEntry(absTo, path.resolve(rootPath)) };
}

async function pathExists(absPath: string): Promise<boolean> {
  try {
    await fs.access(absPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pick the next available "<base> (copy).<ext>" / "<base> (copy N).<ext>"
 * inside `absDirPath` so a paste into the same directory doesn't clash.
 *
 * Mirrors GNOME Files' naming. `path.extname` returns "" for dotfiles like
 * `.gitignore` (preserved as `.gitignore (copy)`) and the last segment for
 * compound suffixes (`archive.tar.gz` becomes `archive.tar (copy).gz` —
 * same compromise Finder makes). The 1000-iteration cap is a defensive
 * upper bound; in practice users never reach it.
 */
async function findAvailableCopyName(absDirPath: string, originalName: string): Promise<string> {
  const ext = path.extname(originalName);
  const base = ext ? originalName.slice(0, -ext.length) : originalName;
  for (let i = 1; i < 1000; i++) {
    const candidate = i === 1 ? `${base} (copy)${ext}` : `${base} (copy ${i})${ext}`;
    if (!(await pathExists(path.join(absDirPath, candidate)))) {
      return candidate;
    }
  }
  throw new Error(`Could not find a free "${originalName}" copy name after 1000 attempts`);
}

export async function getFileInfo(rootPath: string, relativePath: string): Promise<FileInfoResult> {
  const absFile = safePath(rootPath, relativePath);
  await assertRealPathInside(rootPath, absFile);
  const stat = await fs.stat(absFile);
  return {
    stat: {
      size: stat.size,
      modifiedAt: stat.mtime.toISOString(),
      createdAt: stat.birthtime.toISOString(),
      isDirectory: stat.isDirectory(),
      isFile: stat.isFile(),
      isSymlink: (await fs.lstat(absFile)).isSymbolicLink(),
    },
  };
}
