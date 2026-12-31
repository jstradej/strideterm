import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import path from "node:path";

// Whitelist of paths a caller may target as `rootPath`. Without this guard
// the remote LAN client (which holds the access token but is otherwise
// untrusted code on a separate machine) could read or write any file the
// Electron process can see by simply choosing rootPath = "/" or "C:\".
// Wired up by the runtime once workspaces are loaded; until then the
// allowlist is empty and every fs call rejects.
//
// The resolver is told which profile the CALLER is bound to (see
// `withCallerProfile`), so a bound remote client is offered the roots of its own
// profile's workspaces instead of every workspace's. It is `undefined` for a caller
// that is not bound to a profile — the desktop's own IPC, or a master-token client
// with no client id — which keeps the whole list, as before.
let allowedRootsResolver: ((callerProfileId?: string) => string[]) | null = null;

export function setAllowedRootsResolver(resolver: (callerProfileId?: string) => string[]): void {
  allowedRootsResolver = resolver;
}

// The profile of whoever the running fs call is for. Carried through the awaits of one
// call with AsyncLocalStorage rather than threaded through every exported function:
// the path guards (`isRootAllowed`, the symlink-escape fallback) are several calls deep.
const callerProfile = new AsyncLocalStorage<string>();

/** Run `fn` (an fs call) on behalf of a caller bound to `profileId`. */
export function withCallerProfile<T>(profileId: string | undefined, fn: () => T): T {
  return profileId ? callerProfile.run(profileId, fn) : fn();
}

/** The workspace roots a caller bound to `profileId` may name (empty before the runtime installs the resolver). */
export function allowedRootsForProfile(profileId: string): string[] {
  return allowedRootsResolver ? allowedRootsResolver(profileId) : [];
}

// Native Commander grants exist only during the specific local IPC call.
// Never add them to the shared workspace resolver used by remote clients.
const commanderFolder = new AsyncLocalStorage<string>();
export function withCommanderFolder<T>(folder: string, fn: () => T): T {
  return commanderFolder.run(folder, fn);
}

function allowedRootsForCaller(): string[] {
  const profile = callerProfile.getStore();
  const roots = allowedRootsResolver?.(profile) ?? [];
  const folder = !profile && commanderFolder.getStore();
  return folder ? [...roots, folder] : roots;
}

// Strip Windows extended-length / namespace prefixes so the rest of the
// pipeline can compare against plain `C:\…` and `\\server\…` forms. Without
// this, `\\?\C:\Windows` slips past both the regex denylist and the
// allowlist (the resolved path doesn't start with a drive letter).
function stripWindowsNamespacePrefix(p: string): string {
  if (p.startsWith("\\\\?\\UNC\\")) return "\\\\" + p.slice("\\\\?\\UNC\\".length);
  if (p.startsWith("\\\\?\\")) return p.slice("\\\\?\\".length);
  if (p.startsWith("\\\\.\\")) return p.slice("\\\\.\\".length);
  return p;
}

// Path comparisons are case-insensitive on Windows (NTFS/ReFS default) and
// historically case-insensitive on macOS (HFS+ default; APFS configurable).
// Treat both as case-insensitive so `C:\Work\Project` and `c:\work\project`
// match. Linux is case-sensitive — leave it alone.
const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

function normalizePathForCompare(p: string): string {
  const stripped = stripWindowsNamespacePrefix(p);
  let n = path.resolve(stripped).replace(/\\/g, "/").replace(/\/+$/, "");
  if (CASE_INSENSITIVE_FS) n = n.toLowerCase();
  return n;
}

// Hard denylist applied regardless of the workspace allowlist. Even if the
// user explicitly created a workspace at one of these locations (e.g.
// `C:\Windows` or `/etc`) we refuse to read or write through file-manager
// — point the user at a real editor instead. This is defense in depth so
// a careless workspace cwd can't turn into an arbitrary-fs primitive,
// especially when reached via the remote LAN endpoint.
export function isSensitivePath(p: string): boolean {
  if (!p) return true;
  const stripped = stripWindowsNamespacePrefix(p);
  const resolved = path.resolve(stripped);
  const parsed = path.parse(resolved);
  // Filesystem root itself: "/" on POSIX, "C:\" on Windows.
  if (resolved === parsed.root) return true;
  const norm = resolved.replace(/\\/g, "/").toLowerCase();
  // UNC root or partial path (`//server`, `//server/share`). Refuse without
  // an explicit allowlist entry — there's no good default for "is this share
  // sensitive?" so treat them all as sensitive and rely on the workspace
  // having added the exact share when the user opted in.
  if (norm.startsWith("//")) {
    const segments = norm.replace(/^\/+/, "").split("/").filter(Boolean);
    // \\server or \\server\share with no further path component → sensitive.
    if (segments.length <= 2) return true;
  }
  const posixDeny = [
    "/etc",
    "/bin",
    "/sbin",
    "/usr",
    "/var",
    "/boot",
    "/dev",
    "/proc",
    "/sys",
    "/root",
    "/lib",
    "/lib64",
    "/opt",
    "/srv",
  ];
  for (const d of posixDeny) {
    if (norm === d || norm.startsWith(d + "/")) return true;
  }
  // Windows system dirs on any drive letter, comparing the path tail
  // after the drive letter. Catches `C:\Windows`, `D:\Program Files`, etc.
  const winMatch = /^([a-z]):\/(.+)$/.exec(norm);
  if (winMatch) {
    const tail = "/" + winMatch[2];
    const winDeny = [
      "/windows",
      "/program files",
      "/program files (x86)",
      "/programdata",
      "/system volume information",
    ];
    for (const t of winDeny) {
      if (tail === t || tail.startsWith(t + "/")) return true;
    }
  }
  return false;
}

export function isLocalDriveRoot(root: string): boolean {
  return root === path.parse(root).root && (process.platform === "win32" ? /^[a-z]:[\\/]$/i.test(root) : root === "/");
}

// A drive can only be opened by a native, per-window grant. Never treat a
// workspace cwd at / or a remote caller as an authorization for a whole disk.
export function grantedDrive(root: string): boolean {
  return !callerProfile.getStore() && commanderFolder.getStore() === root && isLocalDriveRoot(root);
}

function isRootAllowed(root: string): boolean {
  // Deny first — sensitive system paths are off-limits even if the user
  // has registered them as a workspace cwd.
  if (isSensitivePath(root)) return false;
  if (!allowedRootsResolver) {
    // Resolver not yet installed — be safe and refuse. The runtime registers
    // it during `init()`; tests that bypass init must register their own.
    return false;
  }
  const requested = normalizePathForCompare(root);
  if (!requested) return false;
  for (const allowed of allowedRootsForCaller()) {
    if (!allowed) continue;
    // Skip allowed entries that are themselves sensitive — an absent-minded
    // workspace at `/` shouldn't open up the whole filesystem.
    if (isSensitivePath(allowed)) continue;
    const a = normalizePathForCompare(allowed);
    if (requested === a) return true;
    // Allow drilling into subdirectories of an allowed root (file pickers
    // legitimately walk below the project root).
    if (requested.startsWith(a + "/")) return true;
  }
  return false;
}

/**
 * Resolve and guard a path against traversal outside the root.
 * Returns the absolute path, or throws if it escapes or if `rootPath`
 * itself isn't in the allowlist.
 *
 * Logical check only — `path.resolve` normalises `..` segments but does
 * not follow symlinks. A symlink inside the workspace pointing at
 * `/etc/shadow` would still satisfy this check. Callers that read or
 * write the resolved path must additionally call `assertRealPathInside()`
 * before performing the syscall.
 */
export function safePath(rootPath: string, relativePath: string | null | undefined): string {
  const root = path.resolve(rootPath);
  if (!grantedDrive(root) && !isRootAllowed(root)) {
    throw new Error(`Root path not allowed: ${rootPath}`);
  }
  const resolved = path.resolve(root, relativePath || "");
  if (grantedDrive(root) && resolved !== root && isSensitivePath(resolved)) throw new Error("Protected system path");
  const normalizedRoot = root.endsWith(path.sep) ? root : root + path.sep;
  if (resolved !== root && !resolved.startsWith(normalizedRoot)) {
    throw new Error(`Path traversal blocked: ${relativePath}`);
  }
  return resolved;
}

export function resolveWorkspaceAbsPath(rootPath: string, relativePath: string | null | undefined): string {
  return safePath(rootPath, relativePath);
}

/**
 * Defence in depth against symlink escapes. `safePath` only checks the
 * logical path, so a symlink at `<root>/danger -> /etc` would resolve
 * to `<root>/danger` and pass. Before any fs read/write/delete we also
 * canonicalise the target with `fs.realpath` and verify the *real* path
 * still lives under the root's real path — or under any other root the
 * runtime allowlist covers, so legitimate cross-workspace symlinks
 * (a pnpm shared store, a dev `~/lib` aliased into multiple workspaces)
 * keep working.
 *
 * For create operations the leaf doesn't exist yet, so we realpath the
 * deepest existing ancestor and re-attach the missing tail. That still
 * catches `parent` being a symlink out of the workspace; only the new
 * leaf segment itself is unverified, and a freshly-created file can't
 * be a symlink.
 */
export async function assertRealPathInside(rootPath: string, absoluteTarget: string): Promise<void> {
  const root = path.resolve(rootPath);
  let realRoot: string;
  try {
    realRoot = await fs.realpath(root);
  } catch {
    // The root itself doesn't exist on disk — fall back to the logical
    // root, since `path.resolve` already normalised it. No symlink to
    // canonicalise away.
    realRoot = root;
  }
  // Remote clients may choose a subfolder as rootPath. If that subfolder is
  // itself a symlink, its resolved location must still be in the caller's profile.
  if (callerProfile.getStore() && !(await isCanonicalPathAllowed(realRoot))) {
    throw new Error("Symlink escape blocked");
  }
  let realTarget: string;
  try {
    realTarget = await fs.realpath(absoluteTarget);
  } catch {
    // A dangling link is not a missing file. Opening it for writing would
    // create its target, which we could not canonicalise above.
    if (callerProfile.getStore()) {
      const leaf = await fs.lstat(absoluteTarget).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (leaf?.isSymbolicLink()) throw new Error("Symlink escape blocked");
    }
    // Target missing — walk up to the deepest existing ancestor and
    // realpath that. Anything below it is a path the caller is about
    // to create, which can't itself be a symlink yet.
    let parent = path.dirname(absoluteTarget);
    while (parent !== path.dirname(parent)) {
      try {
        const realParent = await fs.realpath(parent);
        const tail = path.relative(parent, absoluteTarget);
        realTarget = path.resolve(realParent, tail);
        break;
      } catch {
        parent = path.dirname(parent);
      }
    }
    // Loop exited without finding any ancestor — fall back to the
    // logical target. `path.resolve` already eliminated `..` segments,
    // so this is no worse than the pre-realpath state.
    realTarget ??= absoluteTarget;
  }

  // Pre-canonicalise denylist trip-wires. Even if the realpath happens
  // to fall under an allowlisted root (or under the requesting root),
  // refuse anything that lands in `/etc`, `C:\Windows`, etc. The
  // existing root allowlist already filters these, but realpath can
  // route around it: a workspace at `~/proj` with a symlink
  // `~/proj/escape -> /etc` realpaths to `/etc/...`, which the
  // workspace allowlist on its own would have to exhaustively enumerate
  // to block.
  if (isSensitivePath(realTarget)) {
    throw new Error("Symlink escape blocked: target is a sensitive system path");
  }

  // Common case: realpath stays under the requesting workspace's root
  // (or the workspace itself, equal-not-startsWith). Most pnpm /
  // virtualenv layouts hit this branch — they symlink within the same
  // workspace dir.
  const sep = path.sep;
  const normReqRoot = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  if (realTarget === realRoot || realTarget.startsWith(normReqRoot)) return;

  // Fallback: cross-workspace symlinks — accept if the realpath lands
  // under any other root the user has registered (other workspace cwds,
  // git roots, review checkouts). This covers the user who deliberately
  // shares a node_modules across two workspaces; a malicious workspace
  // can only "escape" into something the user already opened, never
  // into arbitrary filesystem.
  if (await isCanonicalPathAllowed(realTarget)) return;

  throw new Error("Symlink escape blocked");
}

export async function isCanonicalPathAllowed(realTarget: string): Promise<boolean> {
  if (!allowedRootsResolver) return false;
  if (grantedDrive(path.parse(realTarget).root) && !isSensitivePath(realTarget)) return true;
  const target = normalizePathForCompare(realTarget);
  for (const allowed of allowedRootsForCaller()) {
    if (!allowed || isSensitivePath(allowed)) continue;
    const absolute = path.resolve(allowed);
    const realAllowed = await fs.realpath(absolute).catch(() => absolute);
    const root = normalizePathForCompare(realAllowed);
    if (target === root || target.startsWith(root + "/")) return true;
  }
  return false;
}
