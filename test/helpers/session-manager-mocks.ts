/**
 * The hoisted state behind the module mocks of the `session-manager*.test.ts` files. It imports nothing that could load a mocked
 * module, so a `vi.mock` factory can load it. Each test file declares its own `vi.mock` calls.
 */
import { vi } from "vitest";

export const handles: FakePtyHandle[] = [];
export const spawnCalls: Array<{ file: string; args: string[]; options: Record<string, unknown> }> = [];
export const spawnState: { error: Error | null } = { error: null };

export class FakePtyHandle {
  dataHandlers: Array<(data: string) => void> = [];
  exitHandlers: Array<(info: { exitCode: number }) => void> = [];
  writes: string[] = [];

  onData(handler: (data: string) => void): void {
    this.dataHandlers.push(handler);
  }

  onExit(handler: (info: { exitCode: number }) => void): void {
    this.exitHandlers.push(handler);
  }

  resize(): void {}

  write(data: string): void {
    this.writes.push(data);
  }

  kill(exitCode = 0): void {
    queueMicrotask(() => {
      this.exitHandlers.forEach((handler) => handler({ exitCode }));
    });
  }
}

export function mockNodePty() {
  return {
    default: {
      spawn: vi.fn((file: string, args: string[], options: Record<string, unknown>) => {
        if (spawnState.error) {
          throw spawnState.error;
        }
        const handle = new FakePtyHandle();
        handles.push(handle);
        spawnCalls.push({ file, args, options });
        return handle;
      }),
    },
  };
}
