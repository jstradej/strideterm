import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { CommanderAccess, commanderScope } from "./commander-access.js";

test("remembered folders survive restart but stay within one workspace and profile", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "commander-access-"));
  try {
    const work = path.join(dir, "work");
    const ws = { profileId: "personal", id: "project", cwd: path.join(work, "repo") };
    const scope = commanderScope(ws);
    const first = new CommanderAccess(() => dir);
    await first.remember(scope, work, first.version(scope));
    const next = new CommanderAccess(() => dir);
    expect(await next.allows(scope, work)).toBe(true);
    expect(await next.allows(scope, ws.cwd)).toBe(true);
    expect(await next.allows(scope, dir)).toBe(false);
    expect(await next.allows(scope, work + "2")).toBe(false);
    for (const change of [{ profileId: "other" }, { id: "other" }, { cwd: work }])
      expect(await next.allows(commanderScope({ ...ws, ...change }), work)).toBe(false);
    const old = next.version(scope);
    await Promise.all([next.forget(scope), next.remember(scope, work, old)]);
    expect(next.version(scope)).not.toBe(old);
    expect(await first.allows(scope, work)).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
