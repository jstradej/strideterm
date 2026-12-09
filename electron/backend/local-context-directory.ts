import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";

function isInside(base: string, target: string): boolean {
  const relative = path.relative(base, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Creates `segments` under `root` one at a time, refusing a symlink or junction on the way and any directory whose
 * real path leaves the real root, so a link planted in the checkout cannot redirect the writes elsewhere.
 */
export async function ensureRealDirectory(root: string, segments: string[], subject: string): Promise<string> {
  const base = await realpath(root);
  let current = base;
  for (const segment of segments) {
    const child = path.join(current, segment);
    await mkdir(child).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const info = await lstat(child);
    if (info.isSymbolicLink() || !info.isDirectory())
      throw new Error(`Refusing to write ${subject}: ${segment} in the checkout is a link or not a folder.`);
    const resolved = await realpath(child);
    if (!isInside(base, resolved))
      throw new Error(`Refusing to write ${subject}: the folder resolves outside the checkout.`);
    current = resolved;
  }
  return current;
}
