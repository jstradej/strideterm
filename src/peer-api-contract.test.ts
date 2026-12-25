import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PEER_API_VERSION } from "../electron/shared/peers.js";
import { createRemoteTransport } from "./transport.js";
import { readSourceFamily } from "../test/helpers/source-family.js";

const SNAPSHOT_PATH = resolve(process.cwd(), "electron/shared/peer-api-contract.json");
const REFRESH_COMMAND =
  "STRIDETERM_UPDATE_PEER_API_CONTRACT=1 npx vitest run --config vite.config.ts src/peer-api-contract.test.ts";

interface Contract {
  apiVersion: number;
  methods: string[];
  routes: string[];
}

function currentContract(): Contract {
  (window as unknown as Record<string, unknown>).StridetermHost = {};
  const transport = createRemoteTransport();
  const methods = Object.keys(transport).sort();
  (window as unknown as { __stridetermRemote?: { suspend?: () => void } }).__stridetermRemote?.suspend?.();
  const server = readSourceFamily("electron/backend/remote-server.ts", "remote-", 16);
  const routes = [...new Set([...server.matchAll(/"(\/api\/[^"]*)"/g)].map((match) => match[1]!))].sort();
  return { apiVersion: PEER_API_VERSION, methods, routes };
}

describe("peer API contract", () => {
  it("keeps every route and remote-transport method of the snapshot until PEER_API_VERSION is bumped", () => {
    const current = currentContract();
    expect(current.routes.length).toBeGreaterThan(50);
    expect(current.methods.length).toBeGreaterThan(50);
    const removedFrom = (from: Contract) => ({
      removedRoutes: from.routes.filter((route) => !current.routes.includes(route)),
      removedMethods: from.methods.filter((method) => !current.methods.includes(method)),
    });
    let snapshot = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) as Contract;
    const before = removedFrom(snapshot);
    const removed = before.removedRoutes.length + before.removedMethods.length > 0;
    // A refresh without a bump must not hide a removal.
    if (
      process.env.STRIDETERM_UPDATE_PEER_API_CONTRACT === "1" &&
      (snapshot.apiVersion !== PEER_API_VERSION || !removed)
    ) {
      writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(current, null, 2)}\n`);
      snapshot = current;
    }
    expect(snapshot.apiVersion, `PEER_API_VERSION changed: regenerate the snapshot with ${REFRESH_COMMAND}`).toBe(
      PEER_API_VERSION,
    );
    expect(
      removedFrom(snapshot),
      `A route or remote-transport method was removed or renamed: an older paired desktop still calls it. Bump PEER_API_VERSION in electron/shared/peers.ts, then regenerate the snapshot with ${REFRESH_COMMAND}`,
    ).toEqual({ removedRoutes: [], removedMethods: [] });
  });
});
