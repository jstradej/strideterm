import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { effectScope, nextTick, ref, type EffectScope } from "vue";
import { ATTENTION_BURST_MS, useAttentionBurst } from "./useAttentionBurst";

let focused = true;
let scope: EffectScope;

beforeEach(() => {
  vi.useFakeTimers();
  focused = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  scope = effectScope();
});
afterEach(() => {
  scope.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function setup(initial = 0) {
  const count = ref(initial);
  const { bursting } = scope.run(() => useAttentionBurst(count))!;
  return { count, bursting };
}

async function setCount(count: { value: number }, value: number) {
  count.value = value;
  await nextTick();
}

describe("useAttentionBurst", () => {
  test("an increase while focused bursts for the burst duration, then goes quiet", async () => {
    const { count, bursting } = setup();
    expect(bursting.value).toBe(false);
    await setCount(count, 1);
    expect(bursting.value).toBe(true);
    vi.advanceTimersByTime(ATTENTION_BURST_MS - 1);
    expect(bursting.value).toBe(true);
    vi.advanceTimersByTime(1);
    expect(bursting.value).toBe(false);
  });

  test("unread present at creation bursts when focused", () => {
    const { bursting } = setup(2);
    expect(bursting.value).toBe(true);
  });

  test("an increase while unfocused waits for the window to gain focus", async () => {
    focused = false;
    const { count, bursting } = setup();
    await setCount(count, 1);
    expect(bursting.value).toBe(false);
    window.dispatchEvent(new Event("focus"));
    expect(bursting.value).toBe(true);
    vi.advanceTimersByTime(ATTENTION_BURST_MS);
    expect(bursting.value).toBe(false);
  });

  test("the pointer entering an unfocused window starts a burst", async () => {
    focused = false;
    const { count, bursting } = setup();
    await setCount(count, 1);
    document.documentElement.dispatchEvent(new Event("pointerenter"));
    expect(bursting.value).toBe(true);
  });

  test("a burst nobody interacted with leaves it pending, so a later pointermove bursts again", async () => {
    const { count, bursting } = setup();
    await setCount(count, 1);
    vi.advanceTimersByTime(ATTENTION_BURST_MS);
    expect(bursting.value).toBe(false);
    window.dispatchEvent(new Event("pointermove"));
    expect(bursting.value).toBe(true);
    vi.advanceTimersByTime(ATTENTION_BURST_MS);
    expect(bursting.value).toBe(false);
  });

  test("interaction during a burst clears pending, so a later focus does not burst", async () => {
    const { count, bursting } = setup();
    await setCount(count, 1);
    window.dispatchEvent(new Event("keydown"));
    expect(bursting.value).toBe(true);
    vi.advanceTimersByTime(ATTENTION_BURST_MS);
    expect(bursting.value).toBe(false);
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("pointermove"));
    expect(bursting.value).toBe(false);
  });

  test("a further increase after the user saw it bursts again", async () => {
    const { count, bursting } = setup();
    await setCount(count, 1);
    window.dispatchEvent(new Event("pointerdown"));
    vi.advanceTimersByTime(ATTENTION_BURST_MS);
    await setCount(count, 2);
    expect(bursting.value).toBe(true);
  });

  test("a decrease alone does not burst", async () => {
    focused = false;
    const { count, bursting } = setup();
    await setCount(count, 3);
    await setCount(count, 2);
    expect(bursting.value).toBe(false);
  });

  test("count dropping to 0 stops the burst and clears pending", async () => {
    const { count, bursting } = setup();
    await setCount(count, 1);
    expect(bursting.value).toBe(true);
    await setCount(count, 0);
    expect(bursting.value).toBe(false);
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("pointermove"));
    expect(bursting.value).toBe(false);
  });

  test("unmounting stops the burst and removes the listeners", async () => {
    focused = false;
    const { count, bursting } = setup();
    await setCount(count, 1);
    window.dispatchEvent(new Event("focus"));
    expect(bursting.value).toBe(true);
    scope.stop();
    expect(bursting.value).toBe(false);
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("pointermove"));
    document.documentElement.dispatchEvent(new Event("pointerenter"));
    expect(bursting.value).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
