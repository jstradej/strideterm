import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "./shared/fs-durable.js";

export function commanderScope(ws: { profileId: string; id: string; cwd: string }) {
  return createHash("sha256")
    .update(JSON.stringify([ws.profileId, ws.id, ws.cwd]))
    .digest("hex");
}

export function coversFolder(root: string, folder: string) {
  if (!path.isAbsolute(root) || path.resolve(root) !== root) return false;
  const rel = path.relative(root, folder);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

// Every candidate is an ancestor of the same workspace, so only the widest
// remembered approval is needed. Serialize edits across desktop windows.
export class CommanderAccess {
  private pending = Promise.resolve();
  private versions = new Map<string, number>();
  constructor(private directory: () => string) {}

  version(scope: string) {
    return this.versions.get(scope) ?? 0;
  }

  private file(scope: string) {
    return path.join(this.directory(), scope + ".json");
  }

  async allows(scope: string, folder: string) {
    try {
      const root: unknown = JSON.parse(await readFile(this.file(scope), "utf8"));
      return typeof root === "string" && coversFolder(root, folder);
    } catch {
      return false;
    }
  }

  private update(action: () => Promise<void>) {
    const next = this.pending.then(action);
    this.pending = next.catch(() => {});
    return next;
  }

  remember(scope: string, root: string, version: number) {
    return this.update(async () => {
      if (this.version(scope) !== version || (await this.allows(scope, root))) return;
      await mkdir(this.directory(), { recursive: true, mode: 0o700 });
      await writeFileAtomic(this.file(scope), JSON.stringify(root));
    });
  }

  forget(scope: string) {
    return this.update(async () => {
      await rm(this.file(scope), { force: true });
      this.versions.set(scope, this.version(scope) + 1);
    });
  }
}
