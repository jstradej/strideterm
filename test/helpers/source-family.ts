// Source-shape tests read production code as text. When a large file is split, its parts keep its name prefix,
// so reading the whole family keeps those tests checking every part (and keeps a "must not contain" from passing
// just because the code moved elsewhere).

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export interface SourceFile {
  file: string;
  text: string;
}

const read = (file: string): SourceFile => ({ file, text: readFileSync(file, "utf8").replaceAll("\r\n", "\n") });

function resolveModule(from: string, specifier: string): string | null {
  const target = path.resolve(path.dirname(from), specifier);
  const candidates = [
    target.replace(/\.js$/, ".ts"),
    target.replace(/\.cjs$/, ".cts"),
    `${target}.ts`,
    path.join(target, "index.ts"),
    target,
  ];
  return candidates.find((candidate) => /\.[cm]?tsx?$/.test(candidate) && existsSync(candidate)) ?? null;
}

/**
 * The entry file first, then every module it reaches through relative imports and re-exports whose file name starts
 * with `prefix`. Only family members are followed further. Paths are relative to the repository root.
 */
export function listSourceFamily(entryFile: string, prefix: string, minFiles: number): SourceFile[] {
  const files = [read(path.resolve(entryFile))];
  const seen = new Set([files[0]!.file]);
  for (let index = 0; index < files.length; index += 1) {
    const { file, text } = files[index]!;
    for (const { fileName: specifier } of ts.preProcessFile(text, true, true).importedFiles) {
      if (!specifier.startsWith(".")) continue;
      const found = resolveModule(file, specifier);
      if (!found || seen.has(found) || !path.basename(found).startsWith(prefix)) continue;
      seen.add(found);
      files.push(read(found));
    }
  }
  return atLeast(files, minFiles, `${entryFile} (${prefix}*)`);
}

export function readSourceFamily(entryFile: string, prefix: string, minFiles: number): string {
  return join(listSourceFamily(entryFile, prefix, minFiles));
}

/**
 * A stylesheet split into `<stem>.css` and `<stem>-*.css` siblings, as one text: the base file first, then the parts
 * in the order the folder's `main.css` or `<stem>-all.css` imports them (parts neither imports follow, sorted).
 */
export function readStyleFamily(directory: string, stem: string, minFiles: number): string {
  const order = ["main.css", `${stem}-all.css`]
    .map((name) => path.join(directory, name))
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
  const position = (name: string) => {
    if (name === `${stem}.css`) return -1;
    const at = order.indexOf(`/${name}"`);
    return at < 0 ? Number.MAX_SAFE_INTEGER : at;
  };
  const names = readdirSync(directory)
    .filter((name) => name === `${stem}.css` || (name.startsWith(`${stem}-`) && name.endsWith(".css")))
    .sort()
    .sort((a, b) => position(a) - position(b));
  return join(
    atLeast(
      names.map((name) => read(path.join(directory, name))),
      minFiles,
      `${directory}/${stem}*.css`,
    ),
  );
}

function atLeast(files: SourceFile[], minFiles: number, what: string): SourceFile[] {
  if (files.length < minFiles)
    throw new Error(`source family ${what}: expected at least ${minFiles} files, found ${files.length}`);
  return files;
}

const join = (files: SourceFile[]) => files.map((source) => source.text).join("\n");
