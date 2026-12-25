import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { listSourceFamily, readSourceFamily, readStyleFamily } from "../../test/helpers/source-family.js";

const root = mkdtempSync(path.join(os.tmpdir(), "strideterm-family-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function write(name: string, text: string): string {
  const file = path.join(root, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

const entry = write(
  "big.ts",
  [
    'import type { A } from "./big-types.js";',
    "import {\r\n  b,\r\n} from './big-b.js';",
    'export * from "./sub/big-c.js";',
    'import "./other.js";',
    'import { pkg } from "big-package";',
  ].join("\r\n"),
);
write("big-types.ts", 'export type A = "types";');
write("big-b.ts", 'import "./big-d.js";\nimport "./big.js";\nexport const b = "b";');
write("big-d.ts", 'export const d = "d";');
write("sub/big-c.ts", 'export const c = "c";');
write("other.ts", 'import "./big-unreached.js";');
write("big-unreached.ts", "export {};");

describe("readSourceFamily", () => {
  test("joins the entry and every prefixed module reached through family members, once each", () => {
    const names = listSourceFamily(entry, "big-", 5).map((source) => path.basename(source.file));
    expect(names).toEqual(["big.ts", "big-types.ts", "big-b.ts", "big-c.ts", "big-d.ts"]);
    const text = readSourceFamily(entry, "big-", 5);
    expect(text).not.toContain("\r");
    expect(text.indexOf('export const c = "c";')).toBeGreaterThan(text.indexOf("big-package"));
  });

  test("throws when the family is smaller than expected", () => {
    expect(() => readSourceFamily(entry, "big-", 6)).toThrow("expected at least 6 files, found 5");
  });

  test("a style family follows the order its main.css imports the parts in", () => {
    write("themed/main.css", '@import "./list.css";\n@import "./list-z.css";\n@import "./list-a.css";');
    write("themed/list.css", ".base {}");
    write("themed/list-a.css", ".a {}");
    write("themed/list-z.css", ".z {}");
    expect(readStyleFamily(path.join(root, "themed"), "list", 3)).toBe(".base {}\n.z {}\n.a {}");
  });

  test("a style family is the base file and its prefixed siblings", () => {
    write("css/pane.css", ".base {}");
    write("css/pane-extra.css", ".extra {}");
    write("css/panel.css", ".unrelated {}");
    expect(readStyleFamily(path.join(root, "css"), "pane", 2)).toBe(".base {}\n.extra {}");
    expect(() => readStyleFamily(path.join(root, "css"), "pane", 3)).toThrow("found 2");
  });
});
