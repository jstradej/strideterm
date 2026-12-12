import { mount, flushPromises } from "@vue/test-utils";
import { defineComponent, ref } from "vue";
import { afterEach, expect, test, vi } from "vitest";
import { provideSettingsAutosave, useSettingsAutosave } from "./useSettingsAutosave.js";

function editor(write: (next: { name: string }, previous: { name: string }) => Promise<void>) {
  const name = ref("original");
  let save!: ReturnType<typeof useSettingsAutosave<{ name: string }>>;
  const component = mount(
    defineComponent({
      setup() {
        save = useSettingsAutosave(() => ({ name: name.value }), write);
        return () => null;
      },
    }),
  );
  return { name, save, component };
}
afterEach(() => vi.useRealTimers());

test.each(["corrected", "original"])(
  "handles a failed outstanding write when the latest value is %s",
  async (latest) => {
    vi.useFakeTimers();
    let reject!: (error: Error) => void;
    const write = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, fail) => {
            reject = fail;
          }),
      )
      .mockResolvedValue(undefined);
    const { name, save, component } = editor(write);
    name.value = "rejected";
    await vi.advanceTimersByTimeAsync(400);
    name.value = latest;
    reject(new Error("Host refused the first value"));
    await flushPromises();
    expect(save.status.value).toBe("saved");
    expect(save.error.value).toBe("");
    expect(write.mock.calls.map(([candidate]) => candidate.name)).toEqual(
      latest === "original" ? ["rejected"] : ["rejected", "corrected"],
    );
    component.unmount();
  },
);

test("flushes edits made in another section while waiting for a slow writer", async () => {
  const write = vi.fn().mockResolvedValue(undefined);
  let finish!: () => void;
  const fast = editor(write);
  const slow = editor(
    () =>
      new Promise<void>((done) => {
        finish = done;
      }),
  );
  let group!: ReturnType<typeof provideSettingsAutosave>;
  const parent = mount(
    defineComponent({
      setup() {
        group = provideSettingsAutosave();
        group.register(fast.save);
        group.register(slow.save);
        return () => null;
      },
    }),
  );
  slow.name.value = "one";
  const leaving = group.flush();
  fast.name.value = "two";
  finish();
  expect(await leaving).toBe(true);
  expect(write).toHaveBeenCalledExactlyOnceWith({ name: "two" }, { name: "original" });
  fast.component.unmount();
  slow.component.unmount();
  parent.unmount();
});

test("edits during a slow write are persisted in order, even when the last edit restores the initial value", async () => {
  vi.useFakeTimers();
  let resolve!: () => void;
  const write = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<void>((done) => {
          resolve = done;
        }),
    )
    .mockResolvedValue(undefined);
  const { name, save, component } = editor(write);
  name.value = "first";
  await vi.advanceTimersByTimeAsync(450);
  name.value = "second";
  name.value = "original";
  const leaving = save.flush();
  expect(save.status.value).toBe("saving");
  expect(write).toHaveBeenCalledTimes(1);
  resolve();
  expect(await leaving).toBe(true);
  expect(write.mock.calls).toEqual([
    [{ name: "first" }, { name: "original" }],
    [{ name: "original" }, { name: "first" }],
  ]);
  component.unmount();
});

test("retries the latest draft against the last successful write", async () => {
  const write = vi.fn().mockRejectedValueOnce(new Error("Offline")).mockResolvedValue(undefined);
  const { name, save, component } = editor(write);
  name.value = "one";
  expect(await save.flush()).toBe(false);
  expect(save.error.value).toBe("Offline");
  name.value = "two";
  save.adopt(() => {
    name.value = "stale broadcast";
  });
  expect(await save.flush()).toBe(true);
  expect(write).toHaveBeenLastCalledWith({ name: "two" }, { name: "original" });
  expect(save.error.value).toBe("");
  component.unmount();
});

test("accepts host updates without echoing them and flushes pending input when a page is replaced", async () => {
  const write = vi.fn().mockResolvedValue(undefined);
  const { name, save, component } = editor(write);
  save.adopt(() => {
    name.value = "host";
  });
  expect(await save.flush()).toBe(true);
  expect(write).not.toHaveBeenCalled();
  name.value = "last keystroke";
  component.unmount();
  await flushPromises();
  expect(write).toHaveBeenCalledExactlyOnceWith({ name: "last keystroke" }, { name: "host" });
});

test("shows a short acknowledgement only for an edit that reached storage", async () => {
  vi.useFakeTimers();
  const write = vi.fn().mockResolvedValue(undefined);
  const { name, save, component } = editor(write);
  name.value = "draft";
  name.value = "original";
  expect(save.status.value).toBe("idle");
  expect(write).not.toHaveBeenCalled();
  name.value = "one";
  await vi.advanceTimersByTimeAsync(400);
  expect(save.status.value).toBe("saved");
  save.adopt(() => {
    name.value = "another window";
  });
  await vi.advanceTimersByTimeAsync(3000);
  expect(save.status.value).toBe("idle");
  expect(write).toHaveBeenCalledTimes(1);
  component.unmount();
});
