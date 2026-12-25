/**
 * Implementations behind the module mocks of the `electron/backend/runtime*.test.ts` files, and the objects a test
 * uses to steer or observe them. Each test file declares its own `vi.mock` calls, because a mock is per test file.
 * Backend modules are imported here as types only, so that loading this module never loads what it mocks.
 */
type ImportOriginal = <T>() => Promise<T>;

// Lets a single test capture log calls made through getLogger(label), for any
// label, without altering real logging behavior for the other tests: every
// call is still forwarded to the real logger (so file output is
// unaffected) — a test just also gets an array of what was logged. Needed
// because runtime.ts calls reconfigureLogger() internally during startup
// (settings-driven log level), which replaces the winston singleton — a naive
// "grab the winston instance and vi.spyOn it" approach taken before this one
// silently stopped observing calls made after that internal reconfiguration.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type LogCall = { level: string; label: string; message: string; meta?: Record<string, any> };
export const logCallCapture = { current: null as LogCall[] | null };
export async function mockLogger(importOriginal: ImportOriginal) {
  const actual = await importOriginal<typeof import("../../electron/backend/logger.js")>();
  const LOG_METHODS = ["error", "warn", "info", "debug", "trace"] as const;
  return {
    ...actual,
    getLogger: (label: string) => {
      const real = actual.getLogger(label);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const wrapped = {} as any;
      for (const method of LOG_METHODS) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wrapped[method] = (message: string, meta?: Record<string, any>) => {
          logCallCapture.current?.push({ level: method, label, message, meta });
          real[method](message, meta);
        };
      }
      return wrapped;
    },
  };
}

export const accountDepsCapture = { current: null as unknown };
export async function mockAccountManager(importOriginal: ImportOriginal) {
  const actual = await importOriginal<typeof import("../../electron/backend/account/account-manager.js")>();
  return {
    ...actual,
    AccountManager: class extends actual.AccountManager {
      constructor(deps: ConstructorParameters<typeof actual.AccountManager>[0]) {
        accountDepsCapture.current = deps;
        super(deps);
      }
    },
  };
}

// Lets a single test force classifyHookEvent to throw so dispatchAgentHookEvent's
// promise genuinely rejects (used by the dispatchAgentHookEvent call-site
// tests) without disturbing any other test — everything else goes through the
// real classifier via `importOriginal`.
export const classifyHookEventOverride = {
  current: null as ((...args: unknown[]) => unknown) | null,
};
export async function mockClassifier(importOriginal: ImportOriginal) {
  const actual = await importOriginal<typeof import("../../electron/backend/notifications/classifier.js")>();
  return {
    ...actual,
    classifyHookEvent: (...args: unknown[]) => {
      if (classifyHookEventOverride.current) return classifyHookEventOverride.current(...args);
      return actual.classifyHookEvent(...(args as Parameters<typeof actual.classifyHookEvent>));
    },
  };
}

// Lets a single test force ensureNotifyScript to resolve { ok: false } (it
// never rejects — see claude-hook-config.ts) so the startup call site's log.error
// on failure can be exercised without touching any other test's real fs write.
export const ensureNotifyScriptOverride = {
  current: null as (() => Promise<{ ok: boolean; path: string; error?: string }>) | null,
};
export async function mockClaudeHookConfig(importOriginal: ImportOriginal) {
  const actual = await importOriginal<typeof import("../../electron/backend/claude-hook-config.js")>();
  return {
    ...actual,
    ensureNotifyScript: (...args: Parameters<typeof actual.ensureNotifyScript>) => {
      if (ensureNotifyScriptOverride.current) return ensureNotifyScriptOverride.current();
      return actual.ensureNotifyScript(...args);
    },
  };
}

// createRuntime() runs the legacy OpenCode migration at startup, and that path
// resolves to the REAL ~/.config/opencode — no fixture indirection. Stub it so
// the suite can't rewrite the developer's own OpenCode config or drop a plugin
// into their plugins directory.
export async function mockOpencodeHookConfig(importOriginal: ImportOriginal) {
  const actual = await importOriginal<typeof import("../../electron/backend/opencode-hook-config.js")>();
  return { ...actual, migrateLegacyOpencodeHooks: async () => ({ cleaned: [], pluginInstalled: false }) };
}

// Starts capturing getLogger(...) calls (see mockLogger above)
// and returns the array they land in. Always pair with `logCallCapture.current
// = null;` in a `finally` so a forgotten reset can't leak into later tests.
export function captureLogCalls(): LogCall[] {
  const calls: LogCall[] = [];
  logCallCapture.current = calls;
  return calls;
}
