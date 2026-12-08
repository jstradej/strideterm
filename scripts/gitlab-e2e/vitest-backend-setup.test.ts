import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The backend setup replaces `globalThis.fetch` with a guard. `realFetch` was captured at setup time, so the tests
 * here only look at whether the guard throws; an allowed host reaches the real fetch and fails on connection, which is
 * a different error than the guard's.
 */
const GUARD = /backend tests do not reach the network/;
const LIVE_ENV = ["STRIDETERM_GITLAB_E2E", "STRIDETERM_GITLAB_E2E_ALLOW_REMOTE", "STRIDETERM_GITLAB_E2E_URL"] as const;

async function guarded(url: string): Promise<"blocked" | "allowed"> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(200) });
  } catch (error) {
    return GUARD.test(String((error as Error)?.message)) ? "blocked" : "allowed";
  }
  return "allowed";
}

describe("backend test network guard", () => {
  beforeEach(() => {
    for (const name of LIVE_ENV) vi.stubEnv(name, "");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("blocks a remote host and lets loopback through", async () => {
    expect(await guarded("https://gitlab.example.test/api/v4/version")).toBe("blocked");
    expect(await guarded("http://127.0.0.1:9/")).toBe("allowed");
    expect(await guarded("http://localhost:9/")).toBe("allowed");
    expect(await guarded("http://[::1]:9/")).toBe("allowed");
  });

  it("ignores the remote opt-in unless both switches are set", async () => {
    vi.stubEnv("STRIDETERM_GITLAB_E2E_URL", "https://gitlab.example.test");
    vi.stubEnv("STRIDETERM_GITLAB_E2E_ALLOW_REMOTE", "1");
    expect(await guarded("https://gitlab.example.test/x")).toBe("blocked");
    vi.stubEnv("STRIDETERM_GITLAB_E2E_ALLOW_REMOTE", "");
    vi.stubEnv("STRIDETERM_GITLAB_E2E", "1");
    expect(await guarded("https://gitlab.example.test/x")).toBe("blocked");
  });

  it("with the opt-in, lets through exactly the host of STRIDETERM_GITLAB_E2E_URL", async () => {
    vi.stubEnv("STRIDETERM_GITLAB_E2E", "1");
    vi.stubEnv("STRIDETERM_GITLAB_E2E_ALLOW_REMOTE", "1");
    // `.invalid` never resolves, so an allowed request fails with a DNS error instead of the guard's.
    vi.stubEnv("STRIDETERM_GITLAB_E2E_URL", "https://gitlab.opt-in.invalid/");
    expect(await guarded("https://gitlab.opt-in.invalid/api/v4/version")).toBe("allowed");
    expect(await guarded("https://other.opt-in.invalid/api/v4/version")).toBe("blocked");
    expect(await guarded("https://evil.test/")).toBe("blocked");
  });

  it("a malformed STRIDETERM_GITLAB_E2E_URL opens nothing", async () => {
    vi.stubEnv("STRIDETERM_GITLAB_E2E", "1");
    vi.stubEnv("STRIDETERM_GITLAB_E2E_ALLOW_REMOTE", "1");
    vi.stubEnv("STRIDETERM_GITLAB_E2E_URL", "not a url");
    expect(await guarded("https://gitlab.example.test/x")).toBe("blocked");
  });
});
