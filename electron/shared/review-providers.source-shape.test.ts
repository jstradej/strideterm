import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * A ratchet against the provider choices that silently send a new provider down the Azure branch (plan §2.2):
 * two-way and longer ternary chains (`provider === "github" ? … : <Azure>`, `isGitLab ? … : isGitHub ? … : …`),
 * "everything else is Azure" checks (`p !== "github" && p !== "gitlab"`, `!isGitHub && !isGitLab`) and
 * `?? "azure-devops"` fallbacks. It does not forbid the old patterns; it
 * records how many each file has today (`review-providers.baseline.json`) and fails when a file has MORE
 * than recorded, a file without a record has any, or a file has FEWER than recorded (so a fix is locked in). New code reads `REVIEW_PROVIDERS` instead.
 *
 * Lowering a count fails until it is recorded, so it cannot creep back:
 *   STRIDETERM_UPDATE_PROVIDER_BASELINE=1 npx vitest run --config vitest.backend.config.ts review-providers.source-shape
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const baselinePath = path.join(here, "review-providers.baseline.json");

/** Never followed: a ternary `?` is not `?.` or `??`, and a type member `isGitHub?:` is not a ternary. */
const NOT_OPTIONAL = String.raw`\s*\?(?![.?:])`;
/** Every spelling of a provider in a literal: the ids, the legacy workspace kind and the settings key. */
const PROVIDER_LITERAL = String.raw`"(?:azure-devops|azure|azureDevops|github|gitlab)"`;
const PROVIDER_FLAG = String.raw`!?\bis(?:GitLab|GitHub|Azure)(?:\.value)?`;
const NEGATED_FLAG = String.raw`!\bis(?:GitLab|GitHub|Azure)(?:\.value)?`;
const PATTERNS: RegExp[] = [
  // A ternary on a provider comparison, any provider: `p === "gitlab" ? … : …`. A chain of them
  // (`p === "gitlab" ? a : p === "github" ? b : c`) is counted once per link.
  new RegExp(String.raw`[!=]==\s*${PROVIDER_LITERAL}${NOT_OPTIONAL}`, "g"),
  // A ternary on a provider flag, any provider (`isGitLab ? … : …`, `!isAzure.value ? …`), chains per link.
  new RegExp(String.raw`${PROVIDER_FLAG}${NOT_OPTIONAL}`, "g"),
  // "Everything else is Azure": `p !== "github" && p !== "gitlab"`, or the same with flags: `!isGitHub.value && !isGitLab.value`.
  new RegExp(String.raw`!==\s*${PROVIDER_LITERAL}\s*&&\s*[\w.$?()[\]]+\s*!==\s*${PROVIDER_LITERAL}`, "g"),
  new RegExp(String.raw`${NEGATED_FLAG}\s*&&\s*${NEGATED_FLAG}`, "g"),
  /\[\s*"azure-devops"\s*,\s*"github"\s*\]/g,
  /\[\s*"azure"\s*,\s*"github"\s*\]/g,
  // The three-way union (`| "gitlab"`) is the correct form and is not counted.
  /"azure-devops"\s*\|\s*"github"(?!\s*\|)/g,
  // A fallback to Azure: `cond ? x : "azure-devops"`, `?? "azure-devops"`, `|| "azure-devops"`.
  /\?[^?:\n]*:\s*"azure-devops"/g,
  /(?:\?\?|\|\|)\s*"azure-devops"/g,
];

const SKIPPED_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "dist-electron",
  "build",
  "coverage",
  ".git",
  ".strideterm",
]);
const SOURCE_FILE = /\.(?:ts|mts|cts|tsx|js|mjs|cjs|vue)$/u;
const TEST_FILE = /\.(?:test|spec)\.[a-z]+$/u;

function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) found.push(...sourceFiles(path.join(directory, entry.name)));
    } else if (entry.isFile() && SOURCE_FILE.test(entry.name) && !TEST_FILE.test(entry.name)) {
      found.push(path.join(directory, entry.name));
    }
  }
  return found;
}

function countPatterns(source: string): number {
  return PATTERNS.reduce((sum, pattern) => sum + (source.match(pattern)?.length ?? 0), 0);
}

function currentCounts(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const root of ["electron", "src"]) {
    for (const file of sourceFiles(path.join(repoRoot, root))) {
      const count = countPatterns(readFileSync(file, "utf8"));
      if (count > 0) counts[path.relative(repoRoot, file).split(path.sep).join("/")] = count;
    }
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

function readBaseline(): Record<string, number> {
  return (JSON.parse(readFileSync(baselinePath, "utf8")) as { files: Record<string, number> }).files;
}

describe("provider choices that fall back to Azure (ratchet)", () => {
  it("the patterns do what the plan says", () => {
    expect(countPatterns('x === "github" ? a : b')).toBe(1);
    expect(countPatterns('x !== "github" ? a : b')).toBe(1);
    expect(countPatterns("const label = isGitHub.value ? 'a' : 'b'")).toBe(1);
    expect(countPatterns("isGitHub ? a : b")).toBe(1);
    expect(countPatterns('["azure-devops", "github"].includes(p)')).toBe(1);
    expect(countPatterns('["azure", "github"]')).toBe(1);
    expect(countPatterns('type P = "azure-devops" | "github"')).toBe(1);
    expect(countPatterns("isAzure ? a : b")).toBe(1);
    expect(countPatterns("const l = isAzure.value ? 'a' : 'b'")).toBe(1);
    expect(countPatterns('const p = known ? known.id : "azure-devops"')).toBe(1);
    expect(countPatterns('const p = providerFromWorkspaceKind(k) ?? "azure-devops"')).toBe(1);
    expect(countPatterns('const p = review.provider || "azure-devops"')).toBe(1);
    // GitLab, chains (counted per link) and negated flags.
    expect(countPatterns('p === "gitlab" ? a : b')).toBe(1);
    expect(countPatterns('const l = isGitLab.value ? "a" : isGitHub.value ? "b" : "c"')).toBe(2);
    expect(countPatterns('p === "gitlab" ? a : p === "github" ? b : c')).toBe(2);
    expect(countPatterns('kind === "gitlab"\n  ? a\n  : kind === "azure"\n    ? b\n    : c')).toBe(2);
    expect(countPatterns('x.review?.provider === "azure-devops" ? a : b')).toBe(1);
    expect(countPatterns("!isGitLab.value ? a : b")).toBe(1);
    expect(countPatterns("isGitLab ? a : isGitHub ? b : isAzure ? c : d")).toBe(3);
    expect(countPatterns('p !== "github" && p !== "gitlab"')).toBe(1);
    expect(countPatterns('const isAzure = p !== "github" && provider.value !== "gitlab"')).toBe(1);
    expect(countPatterns("!isGitHub.value && !isGitLab.value")).toBe(1);
    expect(countPatterns("isGitLab.value || isGitHub.value ? a : b")).toBe(1);
    expect(countPatterns("isAzure?: boolean")).toBe(0);
    expect(countPatterns('x === "gitlab" && y')).toBe(0);
    expect(countPatterns('if (p === "gitlab") return a;')).toBe(0);
    expect(countPatterns("isGitLab.value && y")).toBe(0);
    expect(countPatterns("a ?? isGitLab.value")).toBe(0);
    expect(countPatterns('{ provider: "azure-devops", connectionId }')).toBe(0);
    expect(countPatterns('const m = { "azure-devops": azure }')).toBe(0);
    // Not ternaries / not the old unions.
    expect(countPatterns('x === "github"')).toBe(0);
    expect(countPatterns("isGitHub?: boolean")).toBe(0);
    expect(countPatterns("isGitHub?.x")).toBe(0);
    expect(countPatterns('["azure-devops", "github", "gitlab"]')).toBe(0);
    expect(countPatterns('"azure-devops" | "github" | "gitlab"')).toBe(0);
  });

  it("no file has more of them than the baseline records, and no new file has any", () => {
    const current = currentCounts();
    if (process.env.STRIDETERM_UPDATE_PROVIDER_BASELINE === "1") {
      writeFileSync(
        baselinePath,
        `${JSON.stringify(
          {
            description:
              "Per-file count of provider ternaries, chains and Azure fallbacks (see review-providers.source-shape.test.ts). Only ever lower: regenerate with STRIDETERM_UPDATE_PROVIDER_BASELINE=1.",
            files: current,
          },
          null,
          2,
        )}\n`,
      );
      return;
    }
    const baseline = readBaseline();
    const offenders = Object.entries(current)
      .filter(([file, count]) => count > (baseline[file] ?? 0))
      .map(
        ([file, count]) =>
          `${file}: ${count} (baseline ${baseline[file] ?? "none"}). Read REVIEW_PROVIDERS from electron/shared/review-providers.ts instead of adding a two-way provider choice.`,
      );
    expect(offenders).toEqual([]);
    // The ratchet only turns one way: a count that went DOWN must be recorded, or it can creep back up unseen.
    const stale = Object.entries(baseline)
      .filter(([file, count]) => (current[file] ?? 0) < count)
      .map(
        ([file, count]) =>
          `${file}: ${current[file] ?? 0} (baseline ${count}). Lower it with STRIDETERM_UPDATE_PROVIDER_BASELINE=1.`,
      );
    expect(stale).toEqual([]);
  });
});
