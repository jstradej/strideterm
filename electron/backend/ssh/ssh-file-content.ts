import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { SFTPWrapper } from "ssh2";
import { SSH_FILE_TEXT_MAX_BYTES, type SshFilePreview } from "../../shared/ssh-file-events.js";
import { sftpLstat, sftpPosixRename, sftpRename, sftpSupportsPosixRename, sftpUnlink } from "./sftp-promises.js";
import { SshFileError, toSshFileError } from "./ssh-file-error.js";

const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const imageFormats: Readonly<Record<string, string>> = {
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".gif": "image/gif",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

async function readFile(sftp: SFTPWrapper, file: string, limit: number) {
  const stat = await sftpLstat(sftp, file);
  if (!stat.isFile() || stat.size > limit) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  // SFTP's end offset is inclusive. Read one extra byte to detect growth since lstat.
  await new Promise<void>((resolve, reject) => {
    const stream = sftp.createReadStream(file, { end: limit });
    stream.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    stream.once("error", reject);
    stream.once("close", resolve);
  });
  return size > limit ? null : { bytes: Buffer.concat(chunks, size), stat };
}

function revisionOf(file: NonNullable<Awaited<ReturnType<typeof readFile>>>) {
  const { bytes, stat } = file;
  return createHash("sha256")
    .update(String(stat.mtime))
    .update(":")
    .update(String(stat.mode))
    .update(":")
    .update(bytes)
    .digest("hex");
}

export async function previewSshFile(sftp: SFTPWrapper, file: string): Promise<SshFilePreview> {
  const mime = imageFormats[path.posix.extname(file).toLowerCase()];
  const content = await readFile(sftp, file, mime ? IMAGE_MAX_BYTES : SSH_FILE_TEXT_MAX_BYTES);
  if (!content) return { kind: "unsupported" };
  if (mime) return { kind: "image", src: `data:${mime};base64,${content.bytes.toString("base64")}` };
  if (!content.bytes.includes(0)) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content.bytes);
      return { kind: "text", text, revision: revisionOf(content) };
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  return { kind: "unsupported" };
}

export async function saveSshText(sftp: SFTPWrapper, file: string, text: string, revision: string | null) {
  if (Buffer.byteLength(text) > SSH_FILE_TEXT_MAX_BYTES) {
    throw new SshFileError("limit-exceeded", "Text files are limited to 1 MiB.");
  }
  if (text.includes("\0")) throw new SshFileError("io", "Text cannot contain a NUL character.");
  const changed = () =>
    new SshFileError("conflict", `${file} changed on the host. Open it again before saving.`, [file]);
  const checkCurrent = async () => {
    const current = await readFile(sftp, file, SSH_FILE_TEXT_MAX_BYTES).catch((error: unknown) => {
      if (toSshFileError(error).code === "not-found") return undefined;
      throw error;
    });
    if (revision === null ? current !== undefined : !current || revision !== revisionOf(current)) throw changed();
    return current;
  };

  const current = await checkCurrent();
  if (current && !sftpSupportsPosixRename(sftp)) {
    throw new SshFileError("io", "The SSH server does not support atomic file replacement.");
  }
  const temporary = path.posix.join(path.posix.dirname(file), `.strideterm-${randomUUID()}.part`);
  let created = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const stream = sftp.createWriteStream(temporary, {
        flags: "wx",
        mode: current ? current.stat.mode & 0o777 : 0o644,
      });
      stream.once("open", () => {
        created = true;
      });
      stream.once("error", reject);
      stream.once("close", resolve);
      stream.end(Buffer.from(text, "utf8"));
    });
    await checkCurrent();
    // SFTP's standard rename refuses an existing destination. Replace is opt-in
    // through the OpenSSH extension after checking the original revision.
    if (revision === null) await sftpRename(sftp, temporary, file);
    else await sftpPosixRename(sftp, temporary, file);
    created = false;
  } finally {
    if (created) await sftpUnlink(sftp, temporary).catch(() => {});
  }
}
