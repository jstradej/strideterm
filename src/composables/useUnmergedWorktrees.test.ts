import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { defineComponent, h } from "vue";
import { useUnmergedWorktrees } from "./useUnmergedWorktrees.js";
import { useAppStore } from "../stores/app.js";
import { useNotificationStore } from "../stores/notifications.js";

vi.mock("../lib/renderer-log.js", () => ({ rlog: vi.fn() }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApi = any;

const answer = (pending = false) => ({ rows: [], checkedAt: pending ? null : 1, pending, failed: 0 });

function open(read?: AnyApi) {
  const store = useAppStore() as AnyApi;
  vi.spyOn(store, "getApi").mockReturnValue(read ? { gitUnmergedWorktrees: read } : {});
  let state!: ReturnType<typeof useUnmergedWorktrees>;
  const wrapper = mount(
    defineComponent({
      setup() {
        state = useUnmergedWorktrees();
        return () => h("div");
      },
    }),
  );
  return { wrapper, state };
}

describe("useUnmergedWorktrees", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setActivePinia(createPinia());
  });
  afterEach(() => vi.useRealTimers());

  test("reads on open, again shortly while pending, then every minute until closed", async () => {
    const read = vi.fn().mockResolvedValueOnce(answer(true)).mockResolvedValue(answer());
    const { wrapper, state } = open(read);
    await flushPromises();
    expect(state.result.value?.checkedAt).toBeNull();

    await vi.advanceTimersByTimeAsync(3_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(state.result.value?.checkedAt).toBe(1);

    await vi.advanceTimersByTimeAsync(57_000);
    expect(read).toHaveBeenCalledTimes(3);

    wrapper.unmount();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(read).toHaveBeenCalledTimes(3);
  });

  test("a background failure stays quiet; a failed Retry is shown", async () => {
    const read = vi.fn().mockRejectedValue(new Error("boom"));
    const { wrapper, state } = open(read);
    const showError = vi.spyOn(useNotificationStore() as AnyApi, "showError").mockImplementation(() => {});
    await flushPromises();
    expect(state.failed.value).toBe(true);
    expect(showError).not.toHaveBeenCalled();

    await state.refresh(true);
    expect(showError).toHaveBeenCalledWith("Could not check worktrees", expect.any(Error));
    wrapper.unmount();
  });

  test("a host without the method or the route is unavailable, not failed", async () => {
    const missing = open();
    await flushPromises();
    expect(missing.state.unavailable.value).toBe(true);
    missing.wrapper.unmount();

    setActivePinia(createPinia());
    const old = open(vi.fn().mockRejectedValue(Object.assign(new Error("Not found"), { statusCode: 404 })));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(old.state.unavailable.value).toBe(true);
    expect(old.state.failed.value).toBe(false);
    old.wrapper.unmount();
  });
});
