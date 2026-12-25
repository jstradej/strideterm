/**
 * Shared set-up for the `ipc*.test.ts` files: the electron, logger and usage-discovery mocks and the runtime stub.
 */
import { registerIpc } from "../../electron/backend/ipc.js";

// Captures getLogger(label) calls for the IPC-failure tests below while still
// forwarding every call to the real logger, so other tests are unaffected.
export type LogCall = { level: string; label: string; message: string; meta?: Record<string, unknown> };

/**
 * Minimal runtime stub: every property access returns a callable that
 * returns itself. This satisfies both `runtime.someMethod(...)` (never
 * actually invoked here, since we don't dispatch any IPC calls) and
 * `runtime.on(event, cb)` at registration time, which must return a
 * callable "unsubscribe" function.
 */
export function makeRuntimeStub(): Parameters<typeof registerIpc>[0] {
  const callable = (..._args: unknown[]): unknown => callable;
  return new Proxy(
    {},
    {
      get: (target, property, receiver) =>
        Reflect.has(target, property) ? Reflect.get(target, property, receiver) : callable,
    },
  ) as Parameters<typeof registerIpc>[0];
}
