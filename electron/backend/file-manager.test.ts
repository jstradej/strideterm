import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs/promises";
import { execFile, spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { execFileText } from "./process-utils.js";

// Passthrough spy, so tests can assert what did not reach git.
vi.mock("./process-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./process-utils.js")>();
  return { ...actual, execFileText: vi.fn(actual.execFileText) };
});

import {
  listDirectory,
  searchWorkspaceFiles,
  searchWorkspaceFileContents,
  readFilePreview,
  readFileContent,
  readFileChunk,
  writeFileContent,
  uploadFile,
  createFile,
  createDirectory,
  renameEntry,
  deleteEntry,
  addToGitignore,
  moveEntry,
  copyEntry,
  getGitFileStatus,
  computeFileDiff,
  getGitRefs,
  readFileAtRevision,
  getCommitFiles,
  computeCommitFileDiff,
  setAllowedRootsResolver,
  withCallerProfile,
  withCommanderFolder,
} from "./file-manager.js";

function execGit(cwd: string, args: string[]) {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`git ${args.join(" ")} failed: ${stderr || err.message}`));
      } else {
        resolve({ stdout: stdout.toString(), stderr: stderr.toString() });
      }
    });
  });
}

let tmpRoot: string;

beforeAll(async () => {
  // On macOS os.tmpdir() returns a /var/... path that is a symlink to
  // /private/var/...; git rev-parse --show-toplevel canonicalises to the
  // real path, so path.relative(tmpRoot, top) starts with `..` and the
  // file-manager filters every entry out. Resolve the real path up-front
  // so root and top compare equal.
  const created = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-fm-test-"));
  tmpRoot = await fs.realpath(created);
  // safePath now requires roots to be on a runtime-supplied allowlist.
  // The runtime isn't booted in unit tests — register the temp dir directly.
  setAllowedRootsResolver(() => [tmpRoot]);
});

const ripgrepAvailable = spawnSync("rg", ["--version"], { stdio: "ignore" }).status === 0;
test.skipIf(!ripgrepAvailable)(
  "full text search finds previews, respects ignores with glob, and handles regex",
  async () => {
    const folder = path.join(tmpRoot, "content-search-test");
    await fs.mkdir(folder, { recursive: true });
    await execGit(folder, ["init", "-q"]);
    await fs.writeFile(path.join(folder, "wanted.ts"), "first\nNeedle value\nlast\n");
    await fs.writeFile(path.join(folder, "ignored.md"), "Needle value\n");
    await fs.writeFile(path.join(folder, ".gitignore"), "ignored.ts\n");
    await fs.writeFile(path.join(folder, "ignored.ts"), "Needle value\n");
    await fs.mkdir(path.join(folder, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(folder, "node_modules", "generated.ts"), "Needle value\n");
    await fs.writeFile(path.join(tmpRoot, "external.ts"), "Needle value\n");
    try {
      await fs.symlink(path.join(tmpRoot, "external.ts"), path.join(folder, "linked.ts"));
    } catch {
      // Creating symlinks can require extra privileges on Windows; the rest of the test still runs.
    }
    const result = await searchWorkspaceFileContents("test-owner", {
      rootPath: folder,
      query: "needle",
      regex: false,
      caseSensitive: false,
      glob: "*.ts",
    });
    expect(result.matches).toContainEqual({
      path: "wanted.ts",
      line: 2,
      preview: "Needle value",
    });
    expect(result.matches.map((match) => match.path)).toEqual(["wanted.ts"]);
    await expect(
      searchWorkspaceFileContents("test-owner", {
        rootPath: tmpRoot,
        query: "[",
        regex: true,
        caseSensitive: false,
        glob: "",
      }),
    ).rejects.toThrow("Invalid regular expression");
  },
);

test.skipIf(!ripgrepAvailable)(
  "search continues after an oversized result and preserves case-sensitive regex semantics",
  async () => {
    const folder = path.join(tmpRoot, "large-search");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, "data.ts"), "Needle " + "x".repeat(150000) + "\nneedle small\nNeedle small\n");
    const result = await searchWorkspaceFileContents("large", {
      rootPath: folder,
      query: "^Needle",
      regex: true,
      caseSensitive: true,
    });
    expect(result).toEqual({ matches: [{ path: "data.ts", line: 3, preview: "Needle small" }], partial: true });
  },
);

test.skipIf(!ripgrepAvailable)("full text search marks capped results as partial", async () => {
  const folder = path.join(tmpRoot, "content-search-cap-test");
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "many.txt"), Array.from({ length: 510 }, (_, i) => `needle ${i}`).join("\n"));
  const result = await searchWorkspaceFileContents("cap-owner", {
    rootPath: folder,
    query: "needle",
    regex: false,
    caseSensitive: false,
    glob: "",
  });
  expect(result.matches).toHaveLength(500);
  expect(result.partial).toBe(true);
});

afterAll(async () => {
  if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
});

test("a drive is browsable only within an explicit local grant", async () => {
  const drive = path.parse(tmpRoot).root;
  const protectedName = process.platform === "win32" ? "Windows" : "etc";
  await expect(listDirectory(drive, "")).rejects.toThrow("Root path not allowed");
  await withCommanderFolder(drive, async () => {
    await expect(listDirectory(drive, protectedName)).rejects.toThrow("Protected system path");
    await expect(withCallerProfile("mobile", () => listDirectory(drive, ""))).rejects.toThrow("Root path not allowed");
    await expect(listDirectory(drive, path.relative(drive, tmpRoot))).resolves.toMatchObject({
      path: path.relative(drive, tmpRoot).replaceAll("\\", "/"),
    });
    await expect(readFileContent(drive, "")).rejects.toThrow("sensitive system path");
  });
  await expect(listDirectory(drive, "")).rejects.toThrow("Root path not allowed");
});

test("a local Commander folder is not shared with concurrent calls or remote profiles", async () => {
  const local = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "commander-grant-")));
  try {
    const allowed = withCommanderFolder(local, async () => {
      await expect(withCallerProfile("mobile", () => listDirectory(local, ""))).rejects.toThrow(
        "Root path not allowed",
      );
      await expect(listDirectory(local, "..")).rejects.toThrow("Path traversal");
      return listDirectory(local, "");
    });
    await expect(listDirectory(local, "")).rejects.toThrow("Root path not allowed");
    await expect(allowed).resolves.toMatchObject({ entries: [] });
    await expect(listDirectory(local, "")).rejects.toThrow("Root path not allowed");
  } finally {
    await fs.rm(local, { recursive: true, force: true });
  }
});

describe("file-manager roots follow the caller's profile", () => {
  test("a call made for a profile sees only that profile's roots; a call for none keeps them all", async () => {
    const rootA = path.join(tmpRoot, "profile-a-root");
    const rootB = path.join(tmpRoot, "profile-b-root");
    await fs.mkdir(rootA, { recursive: true });
    await fs.mkdir(rootB, { recursive: true });
    await fs.writeFile(path.join(rootB, "b.txt"), "b only\n");
    const byProfile: Record<string, string[]> = { "profile-a": [rootA], "profile-b": [rootB] };
    setAllowedRootsResolver((profile) => (profile ? (byProfile[profile] ?? []) : [rootA, rootB]));
    try {
      // The same path: allowed for its own profile, refused for another, allowed for an unbound caller.
      expect((await withCallerProfile("profile-b", () => readFileContent(rootB, "b.txt"))).content).toBe("b only\n");
      await expect(withCallerProfile("profile-a", () => readFileContent(rootB, "b.txt"))).rejects.toThrow(
        /Root path not allowed/,
      );
      expect((await readFileContent(rootB, "b.txt")).content).toBe("b only\n");
      // The profile rides through every await of one call, and does not leak into the next one.
      await expect(
        withCallerProfile("profile-a", async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return readFileContent(rootB, "b.txt");
        }),
      ).rejects.toThrow(/Root path not allowed/);
      expect((await readFileContent(rootB, "b.txt")).content).toBe("b only\n");
    } finally {
      setAllowedRootsResolver(() => [tmpRoot]);
    }
  });
});

describe("file-manager root allowlist + denylist", () => {
  test("rejects rootPath outside the allowlist", async () => {
    // Resolver from beforeAll only allows tmpRoot. Anything else throws.
    const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-not-allowed-"));
    try {
      await expect(listDirectory(elsewhere, "")).rejects.toThrow(/Root path not allowed/);
    } finally {
      await fs.rm(elsewhere, { recursive: true, force: true });
    }
  });

  test("rejects sensitive system roots (POSIX + Windows) regardless of allowlist", async () => {
    const sensitive =
      process.platform === "win32"
        ? ["C:\\Windows", "C:\\Windows\\System32", "C:\\Program Files", "C:\\"]
        : ["/etc", "/etc/passwd", "/", "/usr/local"];
    // Promote each sensitive path INTO the allowlist — the denylist should
    // still beat the allowlist, by design.
    const original = (await import("./file-manager.js")).setAllowedRootsResolver;
    original(() => [tmpRoot, ...sensitive]);
    try {
      for (const p of sensitive) {
        await expect(listDirectory(p, "")).rejects.toThrow(/Root path not allowed/);
      }
    } finally {
      // Restore default resolver for the rest of the suite.
      original(() => [tmpRoot]);
    }
  });

  test("rejects access through a symlink that escapes the workspace root", async () => {
    // Windows symlink creation needs Developer Mode or Admin — skip the
    // check there to keep CI green. realpath behaviour still applies on
    // any platform that lets us drop the link.
    if (process.platform === "win32") return;
    const inside = path.join(tmpRoot, "symlink-test");
    await fs.mkdir(inside, { recursive: true });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-outside-"));
    await fs.writeFile(path.join(outside, "secret.txt"), "leaked\n");
    try {
      // Drop a symlink inside the workspace pointing at an unrelated dir.
      // safePath() alone passes — the logical path stays under the root.
      // assertRealPathInside catches it because realpath() canonicalises
      // through the link to `outside`, which is not in the allowlist.
      await fs.symlink(outside, path.join(inside, "evil"));
    } catch {
      // Some sandboxes deny symlink() entirely — give up rather than
      // mark this test inconclusive.
      return;
    }
    await expect(readFileContent(inside, "evil/secret.txt")).rejects.toThrow(/Symlink escape/);
    await expect(readFileChunk(inside, "evil/secret.txt", 0, 16)).rejects.toThrow(/Symlink escape/);
    await expect(listDirectory(inside, "evil")).rejects.toThrow(/Symlink escape/);
    await fs.rm(outside, { recursive: true, force: true });
  });

  test("permits symlinks that resolve into another allowlisted workspace", async () => {
    // Cross-workspace symlinks (pnpm shared store, dev `~/lib` aliased
    // into multiple projects) are a legitimate pattern — the realpath
    // check shouldn't break them. Two sibling workspaces, both on the
    // allowlist, with one symlinking into the other.
    if (process.platform === "win32") return;
    const wsA = path.join(tmpRoot, "ws-A");
    const wsB = path.join(tmpRoot, "ws-B");
    await fs.mkdir(wsA, { recursive: true });
    await fs.mkdir(wsB, { recursive: true });
    await fs.writeFile(path.join(wsB, "shared.txt"), "shared payload\n");
    try {
      await fs.symlink(wsB, path.join(wsA, "shared"));
    } catch {
      return;
    }
    // Both workspaces register on the allowlist for this assertion.
    const original = (await import("./file-manager.js")).setAllowedRootsResolver;
    original(() => [tmpRoot, wsA, wsB]);
    try {
      const result = await readFileContent(wsA, "shared/shared.txt");
      expect(result.content).toBe("shared payload\n");
    } finally {
      original(() => [tmpRoot]);
    }
  });

  test("blocks symlinks that resolve to a denylisted system path even via allowlisted root", async () => {
    // Pathological case: a workspace symlinks straight to `/etc`. Even
    // if the user did this themselves, the file API must refuse — the
    // denylist beats the allowlist by design (see SEC-002).
    if (process.platform === "win32") return;
    const ws = path.join(tmpRoot, "deny-via-symlink");
    await fs.mkdir(ws, { recursive: true });
    try {
      await fs.symlink("/etc", path.join(ws, "system"));
    } catch {
      return;
    }
    await expect(readFileContent(ws, "system/hostname")).rejects.toThrow(/Symlink escape/);
  });

  test("rejects Windows extended-length / UNC-prefixed paths that target system dirs", async () => {
    // Crafted strings — we don't actually open them, the resolver rejects
    // before any fs syscall. Skip on POSIX where these prefixes don't apply.
    if (process.platform !== "win32") return;
    const bypassAttempts = [
      "\\\\?\\C:\\Windows",
      "\\\\?\\C:\\Windows\\System32\\drivers\\etc\\hosts",
      "\\\\?\\UNC\\server\\share\\file.txt",
      "\\\\.\\C:\\Windows",
      "\\\\server\\share",
    ];
    for (const p of bypassAttempts) {
      await expect(listDirectory(p, "")).rejects.toThrow(/Root path not allowed/);
    }
  });
});

describe("readFileChunk", () => {
  test("returns a binary file byte for byte in blocks and marks the last one", async () => {
    const root = path.join(tmpRoot, "chunk-test");
    await fs.mkdir(path.join(root, "sub"), { recursive: true });
    const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 37) % 256));
    await fs.writeFile(path.join(root, "sub", "blob.bin"), bytes);

    const first = await readFileChunk(root, "sub/blob.bin", 0, 600);
    const second = await readFileChunk(root, "sub/blob.bin", 600, 600);
    expect([first.size, first.eof, second.eof]).toEqual([1000, false, true]);
    expect(Buffer.concat([Buffer.from(first.data, "base64"), Buffer.from(second.data, "base64")])).toEqual(bytes);

    await fs.writeFile(path.join(root, "empty.txt"), "");
    expect(await readFileChunk(root, "empty.txt", 0, 16)).toEqual({ data: "", size: 0, eof: true });
  });

  test("refuses a folder, a traversal and a root of another profile", async () => {
    const root = path.join(tmpRoot, "chunk-guard");
    await fs.mkdir(path.join(root, "dir"), { recursive: true });
    await fs.writeFile(path.join(root, "a.txt"), "a");
    await expect(readFileChunk(root, "dir", 0, 16)).rejects.toThrow(/Only a file/);
    await expect(readFileChunk(root, "../../etc/passwd", 0, 16)).rejects.toThrow(/Path traversal/);
    setAllowedRootsResolver((profile) => (profile === "other" ? [] : [tmpRoot]));
    try {
      await expect(withCallerProfile("other", () => readFileChunk(root, "a.txt", 0, 16))).rejects.toThrow(
        /Root path not allowed/,
      );
    } finally {
      setAllowedRootsResolver(() => [tmpRoot]);
    }
  });
});

describe("workspace file uploads", () => {
  async function begin(rootPath: string, name: string, size: number, parentPath = "") {
    const result = await uploadFile({ action: "begin", rootPath, parentPath, name, size });
    if (!("transferId" in result)) throw new Error("Missing transfer ID");
    return { rootPath, transferId: result.transferId };
  }

  test("publishes binary chunks together and keeps an existing file", async () => {
    const root = path.join(tmpRoot, "upload-publish");
    await fs.mkdir(root);
    const transfer = await begin(root, "binary.bin", 4);
    await uploadFile({ ...transfer, action: "chunk", offset: 0, data: "AP8=" });
    await expect(fs.stat(path.join(root, "binary.bin"))).rejects.toMatchObject({ code: "ENOENT" });
    await uploadFile({ ...transfer, action: "chunk", offset: 2, data: "qgA=" });
    await uploadFile({ ...transfer, action: "finish" });
    expect(await fs.readFile(path.join(root, "binary.bin"))).toEqual(Buffer.from([0, 255, 170, 0]));
    await expect(begin(root, "binary.bin", 0)).rejects.toThrow("already exists");
    expect(await fs.readdir(root)).toEqual(["binary.bin"]);
  });

  test("cleans up cancellation, invalid offsets and a destination created during upload", async () => {
    const root = path.join(tmpRoot, "upload-cleanup");
    await fs.mkdir(root);
    await uploadFile({ ...(await begin(root, "cancelled.bin", 2)), action: "cancel" });
    const invalid = await begin(root, "invalid.bin", 2);
    await expect(uploadFile({ ...invalid, action: "chunk", offset: 1, data: "AP8=" })).rejects.toThrow("offset");
    const concurrent = await begin(root, "existing.bin", 0);
    await fs.writeFile(path.join(root, "existing.bin"), "keep");
    await expect(uploadFile({ ...concurrent, action: "finish" })).rejects.toThrow("already exists");
    expect(await fs.readdir(root)).toEqual(["existing.bin"]);
    expect(await fs.readFile(path.join(root, "existing.bin"), "utf8")).toBe("keep");
  });

  test("rejects an upload root that is a symlink outside the authorized roots", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-upload-outside-"));
    const alias = path.join(tmpRoot, "upload-alias");
    try {
      await fs.symlink(outside, alias, "junction");
      await expect(begin(alias, "escaped.bin", 0)).rejects.toThrow("Symlink escape blocked");
      expect(await fs.readdir(outside)).toEqual([]);
    } finally {
      await fs.rm(alias, { force: true });
      await fs.rmdir(outside);
    }
  });

  test("rejects traversal and upload roots the caller may not access", async () => {
    await expect(begin(tmpRoot, "../outside", 0)).rejects.toThrow("Invalid upload file name");
    await expect(begin(tmpRoot, "outside", 0, "..")).rejects.toThrow("Path traversal");
    const requestedRoot = path.join(path.dirname(tmpRoot), "other-profile");
    await expect(begin(requestedRoot, "outside", 0)).rejects.toThrow("Root path not allowed");
  });
});

describe("quick image previews", () => {
  test("normal and local quick views encode file names and quick view keys the URL by modification time", async () => {
    const name = "quick #100% test.png";
    const file = path.join(tmpRoot, name);
    await fs.writeFile(file, Buffer.from([1, 2, 3]));
    const regular = await readFilePreview(tmpRoot, name);
    const quick = await readFilePreview(tmpRoot, name, { allowFileUrl: true });
    const quickUrl = new URL(quick.imageSrc!);
    expect(fileURLToPath(regular.imageSrc!)).toBe(file);
    expect(fileURLToPath(quickUrl)).toBe(file);
    expect(quickUrl.searchParams.get("mtime")).toBe(String((await fs.stat(file)).mtimeMs));
  });

  test("uses bounded data URLs for remote images and preserves the normal preview result", async () => {
    const name = "quick-inline.webp";
    const file = path.join(tmpRoot, name);
    await fs.writeFile(file, Buffer.from([0, 1, 2]));
    expect(await readFilePreview(tmpRoot, name, {})).toMatchObject({
      kind: "image",
      imageSrc: "data:image/webp;base64,AAEC",
      size: 3,
    });
    await fs.truncate(file, 3 * 1024 * 1024);
    expect(await readFilePreview(tmpRoot, name, {})).toMatchObject({ kind: "image", imageSrc: null, truncated: true });
    expect((await readFilePreview(tmpRoot, name)).imageSrc).toMatch(/^file:/);
  });

  test("prefers native thumbnails for large photos and formats the browser cannot decode", async () => {
    const thumbnail = async () => ({ bytes: Buffer.from([0, 1, 2]), mimeType: "image/jpeg" });
    for (const [name, size] of [
      ["quick-native.heic", 3],
      ["quick-native.jpg", 9 * 1024 * 1024],
    ] as const) {
      const file = path.join(tmpRoot, name);
      await fs.writeFile(file, Buffer.from([0, 1, 2]));
      await fs.truncate(file, size);
      expect(await readFilePreview(tmpRoot, name, { allowFileUrl: true, thumbnail })).toMatchObject({
        kind: "image",
        imageSrc: "data:image/jpeg;base64,AAEC",
        mimeType: "image/jpeg",
        size,
      });
    }
  });
});

describe("file-manager core", () => {
  test("listDirectory + path traversal guard", async () => {
    const root = path.join(tmpRoot, "list-test");
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, "a.txt"), "hello");
    await fs.mkdir(path.join(root, "sub"));
    await fs.writeFile(path.join(root, "sub", "b.txt"), "world");

    const result = await listDirectory(root, "");
    const names = result.entries.map((e) => e.name).sort();
    expect(names).toEqual(["a.txt", "sub"]);

    const sub = await listDirectory(root, "sub");
    expect(sub.entries[0].name).toBe("b.txt");

    await expect(listDirectory(root, "../../etc/passwd")).rejects.toThrow(/Path traversal/);
  });

  test("marks a partial directory listing when entries exceed the cap", async () => {
    const root = path.join(tmpRoot, "large-list");
    await fs.mkdir(root);
    for (let i = 0; i < 1000; i += 50) {
      await Promise.all(Array.from({ length: 50 }, (_, j) => fs.writeFile(path.join(root, String(i + j)), "")));
    }
    expect((await listDirectory(root, "")).truncated).toBe(false);
    await fs.writeFile(path.join(root, "extra"), "");
    const result = await listDirectory(root, "");
    expect(result.truncated).toBe(true);
    expect(result.entries).toHaveLength(1000);
  });

  test("readFilePreview text + binary + image discrimination", async () => {
    const root = path.join(tmpRoot, "preview-test");
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, "text.md"), "# Hello\n");
    await fs.writeFile(path.join(root, "binary.bin"), Buffer.from([0, 1, 2, 0, 4]));
    // Tiny PNG header
    await fs.writeFile(path.join(root, "tiny.png"), Buffer.from("89504e470d0a1a0a", "hex"));

    const text = await readFilePreview(root, "text.md");
    expect(text.kind).toBe("text");
    expect(text.content).toMatch(/Hello/);

    const binary = await readFilePreview(root, "binary.bin");
    expect(binary.kind).toBe("binary");

    const image = await readFilePreview(root, "tiny.png");
    expect(image.kind).toBe("image");
    expect(image.imageSrc).toMatch(/file:\/\//);
  });

  test("writeFileContent refuses a stale expectedMtimeMs and accepts a fresh one", async () => {
    const root = path.join(tmpRoot, "mtime-guard");
    await fs.mkdir(root, { recursive: true });
    await writeFileContent(root, "f.txt", "v1");

    const opened = await readFileContent(root, "f.txt");
    expect(typeof opened.mtimeMs).toBe("number");

    const abs = path.join(root, "f.txt");
    await fs.writeFile(abs, "external");
    const bumped = new Date(opened.mtimeMs! + 5000);
    await fs.utimes(abs, bumped, bumped);

    await expect(writeFileContent(root, "f.txt", "mine", opened.mtimeMs)).rejects.toThrow(/^FILE_CHANGED_ON_DISK:/);
    expect(await fs.readFile(abs, "utf-8")).toBe("external");

    const fresh = await readFileContent(root, "f.txt");
    const written = await writeFileContent(root, "f.txt", "mine", fresh.mtimeMs);
    expect(await fs.readFile(abs, "utf-8")).toBe("mine");
    expect(written.mtimeMs).toBe((await readFileContent(root, "f.txt")).mtimeMs);
    await writeFileContent(root, "f.txt", "again", written.mtimeMs);
  });

  test("writeFileContent treats a deleted file with expectedMtimeMs as a conflict", async () => {
    const root = path.join(tmpRoot, "mtime-deleted");
    await fs.mkdir(root, { recursive: true });
    await writeFileContent(root, "gone.txt", "v1");
    const opened = await readFileContent(root, "gone.txt");
    await fs.unlink(path.join(root, "gone.txt"));
    await expect(writeFileContent(root, "gone.txt", "mine", opened.mtimeMs)).rejects.toThrow(
      /FILE_CHANGED_ON_DISK.*deleted/,
    );
    await expect(fs.stat(path.join(root, "gone.txt"))).rejects.toThrow();
  });

  test("writeFileContent without expectedMtimeMs overwrites as before, even a changed file", async () => {
    const root = path.join(tmpRoot, "mtime-none");
    await fs.mkdir(root, { recursive: true });
    await writeFileContent(root, "f.txt", "v1");
    await fs.writeFile(path.join(root, "f.txt"), "external");
    await writeFileContent(root, "f.txt", "mine");
    expect((await readFileContent(root, "f.txt")).content).toBe("mine");
    await writeFileContent(root, "new.txt", "created");
    expect((await readFileContent(root, "new.txt")).content).toBe("created");
  });

  test("CRUD lifecycle: create, write, rename, copy, move, delete", async () => {
    const root = path.join(tmpRoot, "crud-test");
    await fs.mkdir(root, { recursive: true });

    await createFile(root, "", "hello.txt");
    await writeFileContent(root, "hello.txt", "v1");
    await expect(createFile(root, "", "hello.txt")).rejects.toMatchObject({ code: "EEXIST" });
    const r1 = await readFileContent(root, "hello.txt");
    expect(r1.content).toBe("v1");

    await renameEntry(root, "hello.txt", "renamed.txt");
    await createDirectory(root, "", "sub");
    await copyEntry(root, "renamed.txt", "sub/renamed.txt");
    await moveEntry(root, "renamed.txt", "sub/moved.txt");

    const sub = await listDirectory(root, "sub");
    const subNames = sub.entries.map((e) => e.name).sort();
    expect(subNames).toEqual(["moved.txt", "renamed.txt"]);

    await deleteEntry(root, "sub/renamed.txt");
    await deleteEntry(root, "sub");
    const final = await listDirectory(root, "");
    expect(final.entries.length).toBe(0);
  });

  test("readFileContent treats missing task log as an empty log", async () => {
    const root = path.join(tmpRoot, "missing-task-log-test");
    await fs.mkdir(root, { recursive: true });

    const result = await readFileContent(root, ".strideterm/tasks/task-1/TASK_LOG.jsonl");

    expect(result).toEqual({ content: "", size: 0, encoding: "utf-8" });
  });

  test("copyEntry auto-renames on same-directory paste (GNOME Files style)", async () => {
    const root = path.join(tmpRoot, "copy-conflict-test");
    await fs.mkdir(root, { recursive: true });
    await createFile(root, "", "note.txt");
    await writeFileContent(root, "note.txt", "original");

    // First paste of "note.txt" onto itself → "note (copy).txt"
    const r1 = await copyEntry(root, "note.txt", "note.txt");
    expect(r1.entry.name).toBe("note (copy).txt");
    expect((await readFileContent(root, "note (copy).txt")).content).toBe("original");

    // Second paste of "note.txt" → "note (copy 2).txt" (skips the existing one)
    const r2 = await copyEntry(root, "note.txt", "note.txt");
    expect(r2.entry.name).toBe("note (copy 2).txt");

    // Paste of "note (copy).txt" onto itself → "note (copy) (copy).txt"
    // (we don't try to detect / normalise nested "(copy)" suffixes — Finder
    // does the same).
    const r3 = await copyEntry(root, "note (copy).txt", "note (copy).txt");
    expect(r3.entry.name).toBe("note (copy) (copy).txt");
  });

  test("copyEntry preserves dotfile names without inventing extensions", async () => {
    const root = path.join(tmpRoot, "copy-dotfile-test");
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, ".gitignore"), "node_modules\n");

    const r = await copyEntry(root, ".gitignore", ".gitignore");
    expect(r.entry.name).toBe(".gitignore (copy)");
  });

  test("copyEntry auto-renames directories on conflict", async () => {
    const root = path.join(tmpRoot, "copy-dir-test");
    await fs.mkdir(root, { recursive: true });
    await createDirectory(root, "", "stuff");
    await createFile(root, "stuff", "x.txt");

    const r = await copyEntry(root, "stuff", "stuff");
    expect(r.entry.name).toBe("stuff (copy)");
    const inside = await listDirectory(root, "stuff (copy)");
    expect(inside.entries.map((e) => e.name)).toContain("x.txt");
  });

  test("moveEntry refuses to overwrite an existing destination", async () => {
    const root = path.join(tmpRoot, "move-conflict-test");
    await fs.mkdir(root, { recursive: true });
    await createFile(root, "", "a.txt");
    await writeFileContent(root, "a.txt", "alpha");
    await createFile(root, "", "b.txt");
    await writeFileContent(root, "b.txt", "beta");

    await expect(moveEntry(root, "a.txt", "b.txt")).rejects.toThrow(/already exists/i);
    // b.txt must be untouched — both files still there, original content kept
    expect((await readFileContent(root, "a.txt")).content).toBe("alpha");
    expect((await readFileContent(root, "b.txt")).content).toBe("beta");
  });

  test("moveEntry refuses no-op rename to itself", async () => {
    const root = path.join(tmpRoot, "move-self-test");
    await fs.mkdir(root, { recursive: true });
    await createFile(root, "", "same.txt");

    await expect(moveEntry(root, "same.txt", "same.txt")).rejects.toThrow(/same/i);
  });
});

describe("file-manager git integration", () => {
  let repo: string;
  let initialCommit: string;

  beforeAll(async () => {
    repo = path.join(tmpRoot, "git-test");
    await fs.mkdir(repo, { recursive: true });
    await execGit(repo, ["init", "-q"]);
    await execGit(repo, ["config", "user.email", "test@example.com"]);
    await execGit(repo, ["config", "user.name", "Test"]);
    await execGit(repo, ["config", "commit.gpgsign", "false"]);
    await fs.writeFile(path.join(repo, "README.md"), "# Initial\n");
    await fs.writeFile(path.join(repo, "code.js"), "const x = 1;\n");
    await fs.mkdir(path.join(repo, "src"));
    await fs.writeFile(path.join(repo, "src", "index.js"), "export const a = 1;\n");
    await execGit(repo, ["add", "."]);
    await execGit(repo, ["commit", "-q", "-m", "initial"]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const log = (await execGit(repo, ["rev-parse", "HEAD"])) as any;
    initialCommit = log.stdout.trim();
    // Make some changes for status checks
    await fs.writeFile(path.join(repo, "README.md"), "# Initial\nChanged\n");
    await fs.writeFile(path.join(repo, "untracked.txt"), "new\n");
    await fs.writeFile(path.join(repo, "src", "index.js"), "export const a = 2;\n");
  });

  test("non-git path returns isRepo=false", async () => {
    const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-not-git-"));
    try {
      const result = await getGitFileStatus(elsewhere);
      expect(result.isRepo).toBe(false);
    } finally {
      await fs.rm(elsewhere, { recursive: true, force: true });
    }
  });

  test("getGitFileStatus reports modified, untracked, and dir rollups", async () => {
    const status = await getGitFileStatus(repo);
    expect(status.isRepo).toBe(true);
    expect(status.entries["README.md"]?.status).toBe("modified");
    expect(status.entries["untracked.txt"]?.status).toBe("untracked");
    expect(status.entries["src/index.js"]?.status).toBe("modified");
    // Directory rollup picks up nested changes
    expect(status.directories!["src"]).toBe("modified");
  });

  test("getGitFileStatus respects subdirectory rootPath", async () => {
    const subStatus = await getGitFileStatus(path.join(repo, "src"));
    expect(subStatus.isRepo).toBe(true);
    // From src/'s perspective, src/index.js is just "index.js"
    expect(subStatus.entries["index.js"]?.status).toBe("modified");
  });

  test("readFileAtRevision returns committed content", async () => {
    const head = await readFileAtRevision(repo, "README.md", "HEAD");
    expect(head.ok).toBe(true);
    expect(head.content).toBe("# Initial\n");

    const commit = await readFileAtRevision(repo, "README.md", initialCommit);
    expect(commit.ok).toBe(true);
    expect(commit.content).toBe("# Initial\n");

    const missing = await readFileAtRevision(repo, "untracked.txt", "HEAD");
    expect(missing.missing).toBe(true);
  });

  test("Git diffs use the same profile roots as working files", async () => {
    setAllowedRootsResolver((profile) => (profile === "other" ? [] : [tmpRoot]));
    try {
      await expect(withCallerProfile("other", () => computeFileDiff(repo, "README.md"))).rejects.toThrow(
        "Root path not allowed",
      );
      await expect(withCallerProfile("owner", () => computeFileDiff(repo, "README.md"))).resolves.toMatchObject({
        leftContent: "# Initial\n",
        rightContent: "# Initial\nChanged\n",
      });
    } finally {
      setAllowedRootsResolver(() => [tmpRoot]);
    }
  });

  test("computeFileDiff vs HEAD vs commit produce different left/right content", async () => {
    const vsHead = await computeFileDiff(repo, "README.md", { source: "head" });
    expect(vsHead.ok).toBe(true);
    expect(vsHead.leftContent).toBe("# Initial\n");
    expect(vsHead.rightContent).toBe("# Initial\nChanged\n");
    expect(vsHead.leftLabel).toBe("HEAD");
    expect(vsHead.rightLabel).toBe("working tree");
    expect(vsHead.language).toBe("markdown");

    const vsCommit = await computeFileDiff(repo, "README.md", { source: "commit", revisionRef: initialCommit });
    expect(vsCommit.ok).toBe(true);
    expect(vsCommit.leftContent).toBe("# Initial\n");
    expect(vsCommit.leftLabel).toMatch(/commit/);

    const range = await computeFileDiff(repo, "README.md", {
      source: "range",
      baseRef: initialCommit,
      targetRef: "HEAD",
    });
    expect(range.ok).toBe(true);
    expect(range.leftContent).toBe("# Initial\n");
    expect(range.rightContent).toBe("# Initial\n");
    // The working tree has an unstaged "Changed" line, but a revision range
    // must remain pinned to its base/target commits and exclude that local edit.
    expect(range.rightContent).not.toContain("Changed");
    expect(range.leftLabel).toContain("base");
    expect(range.rightLabel).toContain("target");

    const noRef = await computeFileDiff(repo, "README.md", { source: "branch" });
    expect(noRef.ok).toBe(false);
    expect(noRef.leftError).toMatch(/Branch name is required/);
  });

  test("getGitRefs lists branches, current branch, and recent commits for a file", async () => {
    const refs = await getGitRefs(repo, "README.md");
    expect(refs.isRepo).toBe(true);
    expect(refs.branches.length).toBeGreaterThan(0);
    expect(["main", "master"]).toContain(refs.currentBranch);
    expect(refs.commits.length).toBeGreaterThan(0);
    expect(refs.commits[0].subject).toMatch(/initial/);
  });

  test("a renamed path can read a different original path from the base revision", async () => {
    const diff = await computeFileDiff(repo, "code.js", {
      source: "range",
      basePath: "src/index.js",
      baseRef: initialCommit,
      targetRef: initialCommit,
    });
    expect(diff).toMatchObject({
      ok: true,
      leftContent: "export const a = 1;\n",
      rightContent: "const x = 1;\n",
    });
    const missingRevision = await computeFileDiff(repo, "code.js", {
      source: "range",
      baseRef: "missing-commit",
      targetRef: initialCommit,
    });
    expect(missingRevision).toMatchObject({ ok: false, leftMissing: false });
  });

  test("getGitFileStatus(includeIgnored:true) surfaces .gitignore'd entries", async () => {
    // Drop a .gitignore + an ignored file, then check both flag values.
    await fs.writeFile(path.join(repo, ".gitignore"), "ignored.log\n");
    await fs.writeFile(path.join(repo, "ignored.log"), "noise\n");
    try {
      const without = await getGitFileStatus(repo);
      expect(without.entries["ignored.log"]).toBeUndefined();

      const withIgnored = await getGitFileStatus(repo, { includeIgnored: true });
      expect(withIgnored.entries["ignored.log"]?.status).toBe("ignored");
    } finally {
      await fs.rm(path.join(repo, ".gitignore"), { force: true });
      await fs.rm(path.join(repo, "ignored.log"), { force: true });
    }
  });
});

describe("file-manager commit history", () => {
  let repo: string;
  let firstCommit: string;
  let secondCommit: string;

  beforeAll(async () => {
    repo = path.join(tmpRoot, "git-history-test");
    await fs.mkdir(repo, { recursive: true });
    await execGit(repo, ["init", "-q"]);
    await execGit(repo, ["config", "user.email", "test@example.com"]);
    await execGit(repo, ["config", "user.name", "Test"]);
    await execGit(repo, ["config", "commit.gpgsign", "false"]);
    // First commit — creates two files.
    await fs.writeFile(path.join(repo, "alpha.txt"), "alpha v1\n");
    await fs.writeFile(path.join(repo, "beta.txt"), "beta v1\n");
    await execGit(repo, ["add", "."]);
    await execGit(repo, ["commit", "-q", "-m", "first"]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: execGit return type not narrowed in test helper
    firstCommit = ((await execGit(repo, ["rev-parse", "HEAD"])) as any).stdout.trim();
    // Second commit — modifies alpha, deletes beta, adds gamma.
    await fs.writeFile(path.join(repo, "alpha.txt"), "alpha v2\n");
    await fs.rm(path.join(repo, "beta.txt"));
    await fs.writeFile(path.join(repo, "gamma.txt"), "gamma v1\n");
    await execGit(repo, ["add", "-A"]);
    await execGit(repo, ["commit", "-q", "-m", "second"]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: execGit return type not narrowed in test helper
    secondCommit = ((await execGit(repo, ["rev-parse", "HEAD"])) as any).stdout.trim();
  });

  test("getCommitFiles on initial commit lists adds with no parent", async () => {
    const result = await getCommitFiles(repo, firstCommit);
    expect(result.isRepo).toBe(true);
    expect(result.parentHash).toBe(""); // no parent for the first commit
    const paths = result.files.map((f) => f.path).sort();
    expect(paths).toEqual(["alpha.txt", "beta.txt"]);
    expect(result.files.every((f) => f.code === "A")).toBe(true);
  });

  test("getCommitFiles on second commit lists modify + delete + add", async () => {
    const result = await getCommitFiles(repo, secondCommit);
    expect(result.isRepo).toBe(true);
    expect(result.parentHash).toBe(firstCommit);
    const byPath = Object.fromEntries(result.files.map((f) => [f.path, f.code]));
    expect(byPath["alpha.txt"]).toBe("M");
    expect(byPath["beta.txt"]).toBe("D");
    expect(byPath["gamma.txt"]).toBe("A");
  });

  test("getCommitFiles on missing hash returns empty files", async () => {
    const result = await getCommitFiles(repo, "");
    expect(result.isRepo).toBe(true);
    expect(result.files).toEqual([]);
  });

  test("computeCommitFileDiff vs parent and against initial commit", async () => {
    const vsParent = await computeCommitFileDiff(repo, "alpha.txt", secondCommit);
    expect(vsParent.ok).toBe(true);
    expect(vsParent.leftContent).toBe("alpha v1\n");
    expect(vsParent.rightContent).toBe("alpha v2\n");
    expect(vsParent.leftLabel).toMatch(/commit/);
    expect(vsParent.rightLabel).toMatch(/commit/);
    expect(vsParent.source).toBe("commitRange");

    const initial = await computeCommitFileDiff(repo, "alpha.txt", firstCommit);
    expect(initial.leftLabel).toBe("(no parent)");
    expect(initial.leftMissing).toBe(true);
    expect(initial.rightContent).toBe("alpha v1\n");
  });

  test("computeCommitFileDiff with empty hash returns errorDiff", async () => {
    const result = await computeCommitFileDiff(repo, "alpha.txt", "");
    expect(result.ok).toBe(false);
    expect(result.leftError).toMatch(/missing commit hash/i);
  });

  test("refuses option-shaped revisions before git sees them", async () => {
    const option = `--output=${path.join(repo, "written-by-git")}`;
    vi.mocked(execFileText).mockClear();
    await expect(getCommitFiles(repo, option)).rejects.toThrow(/commit hash/);
    await expect(computeCommitFileDiff(repo, "alpha.txt", option)).rejects.toThrow(/revision/);
    await expect(readFileAtRevision(repo, "alpha.txt", option)).rejects.toThrow(/revision/);
    await expect(computeFileDiff(repo, "alpha.txt", { source: "branch", revisionRef: option })).rejects.toThrow(
      /revision/,
    );
    const passed = vi.mocked(execFileText).mock.calls.flatMap((call) => call[1] as string[]);
    expect(passed.filter((arg) => arg.includes("written-by-git"))).toEqual([]);

    const parent = await readFileAtRevision(repo, "alpha.txt", "HEAD~1");
    expect(parent.content).toBe("alpha v1\n");
  });
});

describe("addToGitignore", () => {
  let root: string;
  let seq = 0;

  beforeAll(async () => {
    root = path.join(tmpRoot, "gitignore-test");
    await fs.mkdir(root, { recursive: true });
  });

  /** Fresh sub-root per test so .gitignore files never bleed between tests. */
  async function freshRoot(): Promise<string> {
    const dir = path.join(root, `case-${++seq}`);
    await fs.mkdir(dir, { recursive: true });
    return dir;
  }

  async function readIgnore(dir: string): Promise<string> {
    return fs.readFile(path.join(dir, ".gitignore"), "utf8");
  }

  test("creates .gitignore with an anchored entry and trailing newline", async () => {
    const dir = await freshRoot();
    await fs.writeFile(path.join(dir, "secret.log"), "x\n");

    const result = await addToGitignore(dir, "secret.log");
    expect(result).toEqual({ ok: true, entry: "/secret.log", added: true });
    expect(await readIgnore(dir)).toBe("/secret.log\n");
  });

  test("directories get a trailing slash", async () => {
    const dir = await freshRoot();
    await fs.mkdir(path.join(dir, "node_modules"));

    const result = await addToGitignore(dir, "node_modules", true);
    expect(result.entry).toBe("/node_modules/");
    expect(await readIgnore(dir)).toBe("/node_modules/\n");
  });

  test("appends to an existing .gitignore, fixing a missing final newline", async () => {
    const dir = await freshRoot();
    await fs.writeFile(path.join(dir, ".gitignore"), "*.tmp"); // no trailing newline
    await fs.writeFile(path.join(dir, "out.log"), "x\n");

    await addToGitignore(dir, "out.log");
    expect(await readIgnore(dir)).toBe("*.tmp\n/out.log\n");
  });

  test("is a no-op when the identical entry already exists", async () => {
    const dir = await freshRoot();
    await fs.writeFile(path.join(dir, ".gitignore"), "/dup.log\n");
    await fs.writeFile(path.join(dir, "dup.log"), "x\n");

    const result = await addToGitignore(dir, "dup.log");
    expect(result.added).toBe(false);
    expect(await readIgnore(dir)).toBe("/dup.log\n");
  });

  test("normalises backslash separators to forward slashes", async () => {
    const dir = await freshRoot();
    await fs.mkdir(path.join(dir, "sub"));
    await fs.writeFile(path.join(dir, "sub", "win.txt"), "x\n");

    const result = await addToGitignore(dir, "sub\\win.txt");
    expect(result.entry).toBe("/sub/win.txt");
  });

  test("works for a path that no longer exists on disk", async () => {
    const dir = await freshRoot();
    const result = await addToGitignore(dir, "ghost/never-created.log");
    expect(result).toMatchObject({ ok: true, entry: "/ghost/never-created.log", added: true });
  });

  test("rejects path traversal outside the root", async () => {
    const dir = await freshRoot();
    await expect(addToGitignore(dir, "../escape.txt")).rejects.toThrow(/Path traversal blocked/);
  });

  test("rejects the workspace root itself", async () => {
    const dir = await freshRoot();
    await expect(addToGitignore(dir, ".")).rejects.toThrow(/Cannot add the workspace root/);
    await expect(addToGitignore(dir, "./")).rejects.toThrow(/Cannot add the workspace root/);
  });

  test("end-to-end: an ignored untracked file disappears from git status", async () => {
    const dir = await freshRoot();
    await execGit(dir, ["init", "-q"]);
    await execGit(dir, ["config", "user.email", "test@example.com"]);
    await execGit(dir, ["config", "user.name", "Test"]);
    await execGit(dir, ["config", "commit.gpgsign", "false"]);
    await fs.writeFile(path.join(dir, "README.md"), "# x\n");
    await execGit(dir, ["add", "."]);
    await execGit(dir, ["commit", "-q", "-m", "initial"]);
    await fs.writeFile(path.join(dir, "scratch.log"), "noise\n");

    const before = await getGitFileStatus(dir);
    expect(before.entries["scratch.log"]?.status).toBe("untracked");

    await addToGitignore(dir, "scratch.log");

    const after = await getGitFileStatus(dir);
    expect(after.entries["scratch.log"]).toBeUndefined();
    expect(after.entries[".gitignore"]?.status).toBe("untracked");
  });
});

describe("on-demand project file search", () => {
  async function find(rootPath: string, query = "") {
    const owner = "test";
    const request = { rootPath, query, session: "test" };
    try {
      let result = await searchWorkspaceFiles(owner, { ...request, action: "start" });
      while (!result.done) result = await searchWorkspaceFiles(owner, { ...request, action: "next" });
      return result.matches.map((row) => row.path);
    } finally {
      await searchWorkspaceFiles(owner, { ...request, action: "cancel" });
    }
  }
  test("browses every path across pages without ranking or repeating the first 60", async () => {
    const rootPath = await fs.mkdtemp(path.join(tmpRoot, "pages-"));
    const names = Array.from({ length: 65 }, (_, i) => `item-${i}.ts`);
    await Promise.all(names.map((name) => fs.writeFile(path.join(rootPath, name), "")));
    const request = { rootPath, query: "", session: "browse" };
    try {
      let first = await searchWorkspaceFiles("pages", { ...request, action: "start" });
      while (!first.done) first = await searchWorkspaceFiles("pages", { ...request, action: "next" });
      expect(first.matches).toHaveLength(60);
      const second = await searchWorkspaceFiles("pages", { ...request, action: "next", offset: 60 });
      expect(second.count).toBe(65);
      expect([...first.matches, ...second.matches].map((row) => row.path).sort()).toEqual(names.sort());
    } finally {
      await searchWorkspaceFiles("pages", { ...request, action: "cancel" });
    }
  });
  test("normalizes Windows drive and UNC paths, and keeps POSIX path case", async () => {
    const { relativeSearchPath } = await import("./file-search.js");
    expect(relativeSearchPath("C:\\Work Space", "c:\\Work Space\\src\\Žluťoučký.ts", "win32")).toBe("src/Žluťoučký.ts");
    expect(relativeSearchPath("\\\\server\\share\\repo", "\\\\server\\share\\repo\\test.js", "win32")).toBe("test.js");
    expect(relativeSearchPath("C:\\repo", "D:\\repo\\test.js", "win32")).toBeNull();
    for (const os of ["darwin", "linux"] as const) {
      expect(relativeSearchPath("/work/project", "/work/project/Src/Hello World.ts", os)).toBe("Src/Hello World.ts");
      expect(relativeSearchPath("/work/project", "/work/out/file", os)).toBeNull();
    }
  });
  test("cancel stops the scan, a late next cannot restart it and a new search sees changes", async () => {
    const rootPath = await fs.mkdtemp(path.join(tmpRoot, "fresh-"));
    const request = { rootPath, query: "new", session: "active" };
    const run = searchWorkspaceFiles("window", { ...request, action: "start" });
    await searchWorkspaceFiles("window", { ...request, action: "cancel" });
    expect((await run).matches).toEqual([]);
    expect((await searchWorkspaceFiles("window", { ...request, action: "next" })).expired).toBe(true);
    await fs.writeFile(path.join(rootPath, "new.ts"), "");
    expect(await find(rootPath, "new")).toEqual(["new.ts"]);
    await fs.unlink(path.join(rootPath, "new.ts"));
    expect(await find(rootPath, "new")).toEqual([]);
  });
  test("searches past 100,000 paths with bounded response size and no idle scanner", async () => {
    const { createFileRanker } = await import("../shared/file-search.js");
    const ranker = createFileRanker("file", []);
    for (let i = 0; i < 100001; i++) ranker.add("src/file" + i + ".js");
    ranker.add("file");
    const result = ranker.result();
    expect(result.count).toBe(100002);
    expect(result.matches).toHaveLength(60);
    expect(result.matches[0].path).toBe("file");
  });

  test("includes tracked and new files below the workspace, omits ignored and deleted paths", async () => {
    const repo = await fs.mkdtemp(path.join(tmpRoot, "index-git-"));
    await execGit(repo, ["init", "-q"]);
    await fs.mkdir(path.join(repo, "sub", "nested"), { recursive: true });
    await fs.writeFile(path.join(repo, ".gitignore"), "*.log\n");
    for (const name of ["outside.ts", "sub/nested/tracked.ts", "sub/deleted.txt"])
      await fs.writeFile(path.join(repo, name), "");
    await execGit(repo, ["add", "."]);
    await fs.unlink(path.join(repo, "sub/deleted.txt"));
    await fs.writeFile(path.join(repo, "sub/nested/český název.ts"), "");
    await fs.writeFile(path.join(repo, "sub/ignored.log"), "");
    await fs.mkdir(path.join(repo, "sub/nested/node_modules"), { recursive: true });
    await fs.writeFile(path.join(repo, "sub/nested/node_modules/skip.ts"), "");
    const { gitSearchArgs } = await import("./file-search.js");
    const { stdout } = (await execGit(repo, gitSearchArgs(path.join(repo, "sub")))) as { stdout: string };
    expect(stdout).not.toContain("skip.ts");
    expect(stdout).toContain("nested/tracked.ts");
    const result = await find(path.join(repo, "sub"));
    expect(result.sort()).toEqual(["nested/tracked.ts", "nested/český název.ts"]);
  });
  test("works without either external executable and skips dependencies", async () => {
    const root = await fs.mkdtemp(path.join(tmpRoot, "native-fallback-"));
    await fs.mkdir(path.join(root, "node_modules"));
    await fs.writeFile(path.join(root, "node_modules", "skip.ts"), "");
    await fs.writeFile(path.join(root, "file with spaces.ts"), "");
    const old = process.env.PATH;
    try {
      process.env.PATH = root;
      expect(await find(root)).toEqual(["file with spaces.ts"]);
    } finally {
      process.env.PATH = old;
    }
  });
  test("finds files in unexpanded non-Git directories without following symlinks", async () => {
    const root = await fs.mkdtemp(path.join(tmpRoot, "index-folder-"));
    await fs.mkdir(path.join(root, "nested"));
    await fs.writeFile(path.join(root, "nested", "inside.txt"), "");
    await fs.symlink(path.join(root, "nested"), path.join(root, "alias"), "junction");
    expect(await find(root)).toEqual(["nested/inside.txt"]);
    await expect(find(path.dirname(tmpRoot))).rejects.toThrow("Root path not allowed");
  });
});
