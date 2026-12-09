import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Serves identical GET reads once within ONE agent tool call. `github_get_pull_request` loads the pull request
 * through three layers (lookup, action snapshot, review detail) that each read the same PR and reviews; inside
 * the scope the first read is shared and the rest reuse it. Only reads whose first consumer is awaited before the
 * next one starts may be wrapped: a shared read carries the first caller's abort signal, so concurrently started
 * reads (check runs, statuses) stay unshared.
 *
 * Opt-in per call site: only reads wrapped in `agentMemoRead` are shared, so every other read, and above all a
 * guard that re-reads the pull request to detect a change between two moments (the head after reading files),
 * stays live. Outside a scope `agentMemoRead` just runs the read, so UI paths and every other tool are unchanged.
 * The scope ends with the tool call and is never shared across calls. Writes never go through it.
 */
const readScope = new AsyncLocalStorage<Map<string, Promise<unknown>>>();

export function withAgentReadMemo<T>(fn: () => T): T {
  return readScope.run(new Map(), fn);
}

export function agentMemoRead<R extends Promise<unknown>>(key: readonly unknown[], read: () => R): R {
  const memo = readScope.getStore();
  if (!memo) return read();
  const id = JSON.stringify(key);
  let shared = memo.get(id) as R | undefined;
  if (!shared) {
    shared = read();
    memo.set(id, shared);
    // A failed read is not kept, so a later read in the same call goes to GitHub again instead of replaying it.
    shared.catch(() => {
      if (memo.get(id) === shared) memo.delete(id);
    });
  }
  // Each caller gets its own copy; the layers do not mutate what they read, but they must not be able to.
  return shared.then((value) => structuredClone(value)) as R;
}
