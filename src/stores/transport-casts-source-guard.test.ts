/**
 * The stores call the transport as CallableTransport, so every payload is
 * type-checked against the IPC bridge types (z.infer of the main process's
 * zod schemas). They used to cast it to `any`, which is how Approve sent
 * String(vote) and Resolve sent String(threadId) for months: the handler's
 * z.number() refused both at runtime and nothing in the typecheck noticed.
 *
 * This guard fails when a store goes back to calling a transport method
 * through an `any` cast. Feature probes such as
 * `typeof (api as AnyApi).getPerformanceSnapshot === "function"` call nothing
 * and are not matched.
 */
import { describe, expect, test } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Plain path join rather than `new URL(..., import.meta.url)`: Vite rewrites
// that pattern into an asset request, which resolves to an http:// URL here.
const SRC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// The two large stores and every `app-*.ts` / `git-ui-*.ts` beside them, so a part split out of one is covered.
const STORES = readdirSync(resolve(SRC_DIR, "stores"))
  .filter((name) => name === "app.ts" || name === "git-ui.ts" || name.startsWith("app-") || name.startsWith("git-ui-"))
  .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
  .map((name) => `stores/${name}`);

// `(ctx.getApi() as AnyApi).x(`, `(_api as any)?.x(`, `(api as AnyApi).x(`,
// and `const api = getApi() as AnyApi;` (whose later calls are untyped).
const UNTYPED_CALL = /\(\s*(?:ctx\.)?(?:getApi\(\)|_?api)\s+as\s+(?:AnyApi|any)\s*\)\s*\??\.\s*\w+\s*\(/g;
// Any transport expression (`getApi()`, `_api`, `x.api`, `transport`) bound `as AnyApi`; later calls are untyped:
// `const api = ctx.getApi() as AnyApi;`, `const jiraApi = _api as AnyApi;`.
const UNTYPED_BINDING = /=\s*[\w.$]*(?:[Aa]pi|[Tt]ransport)(?:\(\))?\s+as\s+(?:AnyApi|any)\s*;/g;

describe("stores call the transport with typed payloads", () => {
  test("finds the stores it guards", () => {
    expect(STORES).toEqual(
      expect.arrayContaining([
        "stores/app.ts",
        "stores/app-api-actions.ts",
        "stores/app-dialog-actions.ts",
        "stores/app-activation.ts",
        "stores/app-broadcast.ts",
        "stores/app-init-subscriptions.ts",
        "stores/app-layout-state.ts",
        "stores/app-workspace-actions.ts",
        "stores/git-ui.ts",
        "stores/git-ui-branch-actions.ts",
        "stores/git-ui-conflicts.ts",
        "stores/git-ui-history.ts",
        "stores/git-ui-support.ts",
      ]),
    );
  });

  test.each(STORES)("%s has no transport call through an `any` cast", (file) => {
    const source = readFileSync(resolve(SRC_DIR, file), "utf8");
    const offenders = [...(source.match(UNTYPED_CALL) || []), ...(source.match(UNTYPED_BINDING) || [])];
    expect(offenders, "use `as CallableTransport` (src/transport.ts) so the payload is checked").toEqual([]);
  });

  test("the guard still recognises the shapes it forbids", () => {
    const samples = [
      "(ctx.getApi() as AnyApi).voteAzurePullRequest({ prKey, vote })",
      "(_api as any).gitListBranches(payload)",
      "(_api as AnyApi)?.setGridLayout(layout)",
      "(api as AnyApi).saveProfile(profile)",
    ];
    for (const sample of samples) expect(sample.match(UNTYPED_CALL), sample).not.toBeNull();
    expect("const api = getApi() as AnyApi;".match(UNTYPED_BINDING)).not.toBeNull();
    expect("const jiraApi = _api as AnyApi;".match(UNTYPED_BINDING)).not.toBeNull();
    expect("const state = ctx.payload.value as AnyApi;".match(UNTYPED_BINDING)).toBeNull();
    expect('typeof (api as AnyApi).getPerformanceSnapshot === "function"'.match(UNTYPED_CALL)).toBeNull();
  });
});
