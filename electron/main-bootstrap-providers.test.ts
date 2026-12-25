import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { REVIEW_PROVIDER_IDS, REVIEW_PROVIDERS } from "./shared/review-providers.js";
import { readSourceFamily } from "../test/helpers/source-family.js";

// main.ts cannot be loaded without Electron, so the bootstrap payload is pinned by reading its source (same approach
// as main-peer-windows.test.ts). The renderer reads `payload[<payloadKey>].inbox` of EVERY provider before the first
// state:updated; a provider without a placeholder here is `undefined` on a cold start.
const source = readSourceFamily("electron/main.ts", "main-", 1);

function bootstrapPayloadSource(): string {
  const start = source.indexOf("async function loadBootstrapPayload()");
  expect(start, "loadBootstrapPayload exists").toBeGreaterThan(-1);
  const end = source.indexOf("async function restartRemoteServer()", start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("loadBootstrapPayload carries a placeholder for every review provider", () => {
  test.each([...REVIEW_PROVIDER_IDS])("%s", (id) => {
    const key = REVIEW_PROVIDERS[id].payloadKey;
    const body = bootstrapPayloadSource();
    const at = body.search(new RegExp(String.raw`\n\s{6}${key}: \{`));
    expect(at, `bootstrap payload key "${key}"`).toBeGreaterThan(-1);
    const block = body.slice(at, at + 400);
    expect(block).toContain("connections: []");
    expect(block).toContain("needsMyReview: []");
    expect(block).toContain("myPullRequests: []");
    expect(block).toContain("pullRequests: {}");
  });
});
