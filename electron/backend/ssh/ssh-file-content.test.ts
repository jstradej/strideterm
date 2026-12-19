import { Readable, Writable } from "node:stream";
import type { SFTPWrapper } from "ssh2";
import { expect, test } from "vitest";
import { previewSshFile, saveSshText } from "./ssh-file-content.js";

function remoteFile(onStaged?: (files: Map<string, Buffer>) => void) {
  const files = new Map([["/notes.txt", Buffer.from("original")]]);
  const sftp = {
    _extensions: { "posix-rename@openssh.com": "1" },
    lstat(file: string, callback: (error: Error | null, stat?: unknown) => void) {
      const bytes = files.get(file);
      if (!bytes) callback(Object.assign(new Error("Missing file"), { code: 2 }));
      else callback(null, { isFile: () => true, size: bytes.length, mode: 0o100640, mtime: 1 });
    },
    createReadStream(file: string) {
      return Readable.from([files.get(file)!]);
    },
    createWriteStream(file: string) {
      const chunks: Buffer[] = [];
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(chunk);
          callback();
        },
        final(callback) {
          files.set(file, Buffer.concat(chunks));
          onStaged?.(files);
          callback();
        },
      });
      queueMicrotask(() => stream.emit("open"));
      return stream;
    },
    ext_openssh_rename(from: string, to: string, callback: (error: Error | null) => void) {
      files.set(to, files.get(from)!);
      files.delete(from);
      callback(null);
    },
    unlink(file: string, callback: (error: Error | null) => void) {
      files.delete(file);
      callback(null);
    },
  };
  return { files, sftp: sftp as unknown as SFTPWrapper };
}

test("replaces a matching remote revision atomically", async () => {
  const { files, sftp } = remoteFile();
  const original = await previewSshFile(sftp, "/notes.txt");
  if (original.kind !== "text") throw new Error("Missing text revision");
  await saveSshText(sftp, "/notes.txt", "edited", original.revision);
  expect([...files]).toEqual([["/notes.txt", Buffer.from("edited")]]);
});

test("cleans up the replacement when a concurrent edit arrives during staging", async () => {
  const { files, sftp } = remoteFile((current) => current.set("/notes.txt", Buffer.from("concurrent change")));
  const original = await previewSshFile(sftp, "/notes.txt");
  if (original.kind !== "text") throw new Error("Missing text revision");
  await expect(saveSshText(sftp, "/notes.txt", "edited", original.revision)).rejects.toMatchObject({
    code: "conflict",
  });
  expect([...files]).toEqual([["/notes.txt", Buffer.from("concurrent change")]]);
});
