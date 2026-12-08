import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Source-shape guard for the GitLab modules (plan §10, pattern of jira-logging-source-shape.test.ts): what may
 * reach a logger, and where the token header may be named. It reads the source, so a new module that breaks the
 * rule fails here even if no behavioural test covers it.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const production = readdirSync(here, { withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name))
  .filter((entry) => /^(gitlab-.*|runtime-gitlab-.*)\.ts$/.test(entry.name))
  .map((entry) => path.join(here, entry.name));

const logCalls = (source: string) =>
  [...source.matchAll(/\blog(?:ger)?\.(?:warn|info|error|debug)\(([\s\S]*?)\);/g)].map((match) => match[1]);

/** Drops the text of string literals (so the word "token" in a message is fine) but keeps `${expressions}`. */
function withoutLiteralText(call: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < call.length; i++) {
    const ch = call[i];
    if (!quote) {
      if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      else out += ch;
    } else if (ch === "\\") {
      i++;
    } else if (ch === quote) {
      quote = "";
    } else if (quote === "`" && ch === "$" && call[i + 1] === "{") {
      const end = call.indexOf("}", i);
      out += ` ${call.slice(i + 2, end < 0 ? call.length : end)} `;
      i = end < 0 ? call.length : end;
    }
  }
  return out;
}

const FORBIDDEN_IN_LOG_ARGS =
  /\b(headers|authorization|token|pat|privateToken|accessToken|body|bodyText|responseText|trace|logText|jobLog|note|noteBody)\b|\.cause\.message/i;

describe("what the GitLab modules put in the log", () => {
  it("the scanner flags identifiers and template expressions but not words inside messages", () => {
    const flagged = (call: string) => FORBIDDEN_IN_LOG_ARGS.test(withoutLiteralText(call));
    expect(flagged('"token refresh failed", { id }')).toBe(false);
    expect(flagged('"verify failed", { token }')).toBe(true);
    expect(flagged("`failed ${error.headers}`")).toBe(true);
    expect(flagged("`failed for ${connectionId}`")).toBe(false);
    expect(flagged('"x", { body: note }')).toBe(true);
  });

  it("finds the GitLab production modules", () => {
    const names = production.map((file) => path.basename(file));
    for (const expected of [
      "gitlab-api.ts",
      "gitlab-utils.ts",
      "gitlab-pr-summary.ts",
      "gitlab-audit-log-store.ts",
      "gitlab-anchor.ts",
    ]) {
      expect(names).toContain(expected);
    }
  });

  it("never hands headers, a token, a comment body or log text to a logger", () => {
    const offenders: string[] = [];
    for (const file of production) {
      const source = readFileSync(file, "utf8");
      for (const call of logCalls(source)) {
        if (FORBIDDEN_IN_LOG_ARGS.test(withoutLiteralText(call))) {
          offenders.push(`${path.relative(here, file)}: ${call.slice(0, 80).replace(/\s+/g, " ")}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("does not use console.* (a failed action goes through the central logging)", () => {
    const offenders = production.filter((file) =>
      /\bconsole\.(log|warn|error|info|debug)\b/.test(readFileSync(file, "utf8")),
    );
    expect(offenders.map((file) => path.basename(file))).toEqual([]);
  });

  it("names the token header only in the API client", () => {
    const offenders = production
      .filter((file) => path.basename(file) !== "gitlab-api.ts")
      .filter((file) => /PRIVATE-TOKEN/i.test(readFileSync(file, "utf8")));
    expect(offenders.map((file) => path.basename(file))).toEqual([]);
  });

  it("the API client never passes a redirect target or a response body to the audit logger", () => {
    const source = readFileSync(path.join(here, "gitlab-api.ts"), "utf8");
    const calls = [...source.matchAll(/auditLogger\(\{([\s\S]*?)\}\)/g)].map((m) => m[1]);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call).not.toMatch(/\b(body|text|headers|location|next)\b/);
    }
  });
});
