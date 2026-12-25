/**
 * The hoisted state behind the module mocks of the `account-manager*.test.ts` files. It imports nothing that could load a mocked
 * module, so a `vi.mock` factory can load it. Each test file declares its own `vi.mock` calls.
 */
import { vi } from "vitest";

/**
 * The desktop log, captured (S01–S04). The manager logs every failed operation and every late answer
 * it withheld; the tests below check that those lines exist and carry no address, token or key.
 */
export const logSpy = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), trace: vi.fn() };
export function mockLogger() {
  return { getLogger: () => logSpy };
}
