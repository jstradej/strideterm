import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGitHubIssueCache, type GitHubIssueCache } from "./github-issue-cache.js";
import { createGitHubIssueReads } from "./github-issue-reads.js";

const roots: string[] = [];
const open: GitHubIssueCache[] = [];
let clock = 1_000_000;

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "strideterm-github-issue-reads-"));
  roots.push(root);
  const cache = createGitHubIssueCache(path.join(root, "github-issue-cache.sqlite"), { now: () => clock });
  open.push(cache);
  return { cache, reads: createGitHubIssueReads(cache) };
}

afterEach(async () => {
  for (const cache of open.splice(0)) cache.close();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

const base = { connectionId: "gh", scope: "scope-a", key: "search:v1:q", ttlMs: 1000 };

describe("GitHub issue reads", () => {
  it("serves a fresh stored answer without a request and reports where it came from", async () => {
    const { reads } = await setup();
    const load = vi.fn(async () => ({ value: { issues: [1] } }));
    const first = await reads.read({ ...base, load });
    const second = await reads.read({ ...base, load });
    expect(load).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ issues: [1], cache: { source: "network", stale: false } });
    expect(second).toMatchObject({ issues: [1], cache: { source: "cache", stale: false, fetchedAt: clock } });
  });

  it("never gives a stale answer to a plain read, but gives it to cacheOnly", async () => {
    const { reads } = await setup();
    let issues = 1;
    const load = vi.fn(async () => ({ value: { issues: [issues] } }));
    await reads.read({ ...base, load });
    clock += 1001;
    const stored = await reads.read({ ...base, load, options: { cacheOnly: true } });
    expect(stored).toMatchObject({ issues: [1], cache: { source: "cache", stale: true } });
    expect(load).toHaveBeenCalledTimes(1);
    issues = 2;
    const plain = await reads.read({ ...base, load });
    expect(plain).toMatchObject({ issues: [2], cache: { source: "network" } });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("answers a cacheOnly read with null when nothing is stored, without a request", async () => {
    const { reads } = await setup();
    const load = vi.fn(async () => ({ value: {} }));
    expect(await reads.read({ ...base, load, options: { cacheOnly: true } })).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it("forceRefresh skips a fresh stored answer", async () => {
    const { reads } = await setup();
    const load = vi.fn(async () => ({ value: { n: 1 } }));
    await reads.read({ ...base, load });
    await reads.read({ ...base, load, options: { forceRefresh: true } });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("does not read stored JSON for a forced refresh, while cacheOnly still wins", async () => {
    const { reads, cache } = await setup();
    await reads.read({ ...base, load: async () => ({ value: { n: 1 } }) });
    const readAny = vi.spyOn(cache, "readAny");
    const forced = await reads.read({
      ...base,
      options: { forceRefresh: true },
      load: async () => ({ value: { n: 2 } }),
    });
    expect(forced).toMatchObject({ n: 2 });
    expect(readAny).not.toHaveBeenCalled();
    const cacheOnly = await reads.read({
      ...base,
      options: { forceRefresh: true, cacheOnly: true },
      load: vi.fn(),
    });
    expect(cacheOnly).toMatchObject({ n: 2, cache: { source: "cache" } });
    expect(readAny).toHaveBeenCalledTimes(1);
  });

  it("shares one request between concurrent identical reads", async () => {
    const { reads } = await setup();
    let release!: () => void;
    const load = vi.fn(
      () =>
        new Promise<{ value: { n: number } }>((resolve) => {
          release = () => resolve({ value: { n: 1 } });
        }),
    );
    const first = reads.read({ ...base, load });
    const second = reads.read({ ...base, load });
    release();
    expect(await first).toMatchObject({ n: 1 });
    expect(await second).toMatchObject({ n: 1 });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("lets a caller whose joined read was cancelled by another caller read again", async () => {
    const { reads } = await setup();
    const controller = new AbortController();
    const load = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            controller.signal.addEventListener("abort", () =>
              reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            );
          }),
      )
      .mockResolvedValueOnce({ value: { n: 2 } });
    const owner = reads.read({ ...base, load, signal: controller.signal });
    const joined = reads.read({ ...base, load });
    controller.abort();
    await expect(owner).rejects.toMatchObject({ name: "AbortError" });
    expect(await joined).toMatchObject({ n: 2 });
  });

  it("does not store what a read found after a write began, and drops the stored pages", async () => {
    const { reads, cache } = await setup();
    await reads.read({ ...base, key: "search:v1:other", load: async () => ({ value: { n: 0 } }) });
    await reads.read({ ...base, key: "filters:v1:x", load: async () => ({ value: { labels: [] } }) });
    let release!: () => void;
    const slow = reads.read({
      ...base,
      load: () =>
        new Promise<{ value: { n: number } }>((resolve) => {
          release = () => resolve({ value: { n: 1 } });
        }),
    });
    reads.invalidateIssues("gh", base.scope);
    release();
    // The read still answers, but a later read asks GitHub again instead of finding the older result.
    expect(await slow).toMatchObject({ n: 1, cache: { source: "network" } });
    expect(cache.readAny(base.scope, base.key)).toBeUndefined();
    expect(cache.readAny(base.scope, "search:v1:other")).toBeUndefined();
    expect(cache.readAny(base.scope, "filters:v1:x")).toBeDefined();
  });

  it("invalidates the given scope even when this session has not read it yet", async () => {
    const { reads, cache } = await setup();
    cache.write("restored-scope", "detail:v1:a", { n: 1 }, { connectionId: "gh" });
    reads.invalidateIssues("gh", "restored-scope");
    expect(cache.readAny("restored-scope", "detail:v1:a")).toBeUndefined();
  });

  it("refreshes independently and keeps the new result when an older read finishes later", async () => {
    const { reads } = await setup();
    let release!: () => void;
    const slow = vi.fn(
      () =>
        new Promise<{ value: { n: number } }>((resolve) => {
          release = () => resolve({ value: { n: 1 } });
        }),
    );
    const plain = reads.read({ ...base, load: slow });
    const forced = vi.fn(async () => ({ value: { n: 2 } }));
    expect(await reads.read({ ...base, load: forced, options: { forceRefresh: true } })).toMatchObject({ n: 2 });
    expect(forced).toHaveBeenCalledTimes(1);
    release();
    expect(await plain).toMatchObject({ n: 1 });
    const laterLoad = vi.fn();
    expect(await reads.read({ ...base, load: laterLoad })).toMatchObject({ n: 2, cache: { source: "cache" } });
    expect(laterLoad).not.toHaveBeenCalled();
  });

  it("keeps a refresh joinable when the earlier read finishes first", async () => {
    const { reads } = await setup();
    let finishRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => (finishRefresh = resolve));
    const earlier = reads.read({ ...base, load: async () => ({ value: { n: 1 } }) });
    const refresh = reads.read({
      ...base,
      options: { forceRefresh: true },
      load: async () => {
        await refreshGate;
        return { value: { n: 2 } };
      },
    });

    await expect(earlier).resolves.toMatchObject({ n: 1 });
    const load = vi.fn(async () => ({ value: { n: 3 } }));
    await expect(reads.read({ ...base, options: { cacheOnly: true }, load })).resolves.toBeNull();
    const joined = reads.read({ ...base, load });
    finishRefresh();
    await expect(refresh).resolves.toMatchObject({ n: 2 });
    await expect(joined).resolves.toMatchObject({ n: 2, cache: { source: "network" } });
    await expect(reads.read({ ...base, load })).resolves.toMatchObject({ n: 2, cache: { source: "cache" } });
    expect(load).not.toHaveBeenCalled();
  });

  it("answers without storing when the loader says so", async () => {
    const { reads, cache } = await setup();
    const result = await reads.read({
      ...base,
      key: "filters:v1:x",
      load: async () => ({ value: { partial: true }, skipStore: true }),
    });
    expect(result).toMatchObject({ partial: true });
    expect(cache.readAny(base.scope, "filters:v1:x")).toBeUndefined();
  });

  it("never reads another scope's entry and drops a removed connection's entries", async () => {
    const { reads, cache } = await setup();
    await reads.read({ ...base, load: async () => ({ value: { who: "a" } }) });
    expect(await reads.read({ ...base, scope: "scope-b", options: { cacheOnly: true }, load: vi.fn() })).toBeNull();
    reads.removeConnection("gh");
    expect(cache.readAny(base.scope, base.key)).toBeUndefined();
  });

  it("reads straight from the network without a cache", async () => {
    const reads = createGitHubIssueReads(undefined);
    const load = vi.fn(async () => ({ value: { n: 1 } }));
    expect(await reads.read({ ...base, load })).toMatchObject({ n: 1, cache: { source: "network" } });
    expect(await reads.read({ ...base, load, options: { cacheOnly: true } })).toBeNull();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("does not store a failed read", async () => {
    const { reads, cache } = await setup();
    await expect(
      reads.read({
        ...base,
        load: async () => {
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("boom");
    expect(cache.readAny(base.scope, base.key)).toBeUndefined();
  });
});
