import { describe, expect, test } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Guard against single-key shortcuts that eat what the user types. A handler that reacts to a plain letter
 * must skip text entry with isTextEntryTarget (lib/text-entry.ts): a note's Shift+A once acked every
 * notification instead of typing "A".
 */

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Every letter shortcut in these files needs Ctrl/Cmd or Alt, so typing never reaches one.
const MODIFIER_ONLY = new Set([
  "app/terminal-controller.ts",
  "components/dialogs/MergeEditorPanel.vue",
  "components/workspace/docker/DockerDetailLog.vue",
  "components/workspace/file-manager/file-shortcuts.ts",
  "composables/useKeyboardShortcuts.ts",
]);

const KEY_HANDLER = /keydown|KeyboardEvent/;
const PLAIN_KEY = /case\s+"[^"\\\s]"\s*:|key(?:\.toLowerCase\(\))?\s*===\s*"[^"\\\s]"|code\s*===\s*"Key[A-Z]"/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
    return /\.(vue|ts)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
  });
}

describe("single-key shortcuts leave text entry alone", () => {
  test("every plain-key handler checks isTextEntryTarget", () => {
    const offenders = sourceFiles(SRC)
      .map((file) => ({ name: relative(SRC, file).replace(/\\/g, "/"), source: readFileSync(file, "utf8") }))
      .filter(({ name, source }) => KEY_HANDLER.test(source) && PLAIN_KEY.test(source) && !MODIFIER_ONLY.has(name))
      .filter(({ source }) => !source.includes("isTextEntryTarget("))
      .map(({ name }) => name);
    expect(offenders).toEqual([]);
  });
});
