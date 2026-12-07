import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { waitForPtyExits } from "./pty-exit-wait.js";

function fakePty() {
  let listener: (() => void) | undefined;
  return {
    onExit: (cb: () => void) => {
      listener = cb;
    },
    exit: () => listener?.(),
  };
}

describe("waitForPtyExits", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test("resolves at once without handles", async () => {
    await expect(waitForPtyExits([])).resolves.toBeUndefined();
  });

  test("waits for every exit and the worker teardown time", async () => {
    const a = fakePty();
    const b = fakePty();
    let done = false;
    void waitForPtyExits([a, b], 2000, 1200).then(() => (done = true));
    a.exit();
    b.exit();
    await vi.advanceTimersByTimeAsync(1199);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });

  test("an exit after the teardown time resolves at once", async () => {
    const a = fakePty();
    let done = false;
    void waitForPtyExits([a], 2000, 1200).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(1500);
    expect(done).toBe(false);
    a.exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
  });

  test("gives up at the cap when a process never exits", async () => {
    let done = false;
    void waitForPtyExits([fakePty()], 2000, 1200).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(1999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });

  test("a handle whose onExit throws does not block", async () => {
    const broken = {
      onExit: () => {
        throw new Error("disposed");
      },
    };
    let done = false;
    void waitForPtyExits([broken], 2000, 10).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toBe(true);
  });
});
