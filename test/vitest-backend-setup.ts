/**
 * Vitest setup for the node-environment backend tests.
 *
 * Backend tests never reach the internet. A real runtime fires its deferred
 * GitHub release check from every fixture once a test advances fake time past
 * 10 s, so one run of runtime.test.ts sent ~500 requests to api.github.com —
 * mostly answered 403 by the rate limit, and under fake timers an unanswered
 * one stalled the test that started it, then every fake-timer test after it
 * (the Windows release build, twice). Outbound fetch now fails the way an
 * offline machine does; loopback servers started by the tests themselves stay
 * reachable, and a test that needs a remote answer stubs `fetch` itself.
 *
 * One opt-in exception: the live GitLab suite (`gitlab.live.e2e.test.ts`) may reach the host of
 * `STRIDETERM_GITLAB_E2E_URL` when BOTH `STRIDETERM_GITLAB_E2E=1` and `STRIDETERM_GITLAB_E2E_ALLOW_REMOTE=1` are set
 * (for gitlab.com, plan §12.5). Only that one hostname is let through, and the variables are read per request.
 */

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const realFetch = globalThis.fetch;

/** Hostname of the live-suite GitLab when the remote opt-in is on, else `null`. */
function liveGitLabHost(): string | null {
  if (process.env.STRIDETERM_GITLAB_E2E !== "1" || process.env.STRIDETERM_GITLAB_E2E_ALLOW_REMOTE !== "1") return null;
  try {
    return new URL(process.env.STRIDETERM_GITLAB_E2E_URL || "").hostname || null;
  } catch {
    return null;
  }
}

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  // The opt-in live GitHub tests (STRIDETERM_GH_LIVE=1) are the one place that talks to the real service.
  if (
    process.env.STRIDETERM_GH_LIVE !== "1" &&
    !LOOPBACK_HOSTS.has(url.hostname) &&
    url.hostname !== liveGitLabHost()
  ) {
    throw new TypeError(`fetch failed: backend tests do not reach the network (${url.origin})`);
  }
  return realFetch(input, init);
}) as typeof fetch;

import { DatabaseSync } from "node:sqlite";
import os from "node:os";
console.log("PROFILE tmpdir", os.tmpdir());
for (const method of ["exec", "close", "prepare"] as const) {
  const fn = DatabaseSync.prototype[method];
  Object.assign(DatabaseSync.prototype, {
    [method]: new Proxy(fn, {
      apply(target, self, args) {
        const now = process.hrtime.bigint();
        try {
          return Reflect.apply(target, self, args);
        } finally {
          const ms = Number(process.hrtime.bigint() - now) / 1e6;
          if (ms > 3) console.log("PROFILE db", method, ms);
        }
      },
    }),
  });
}
