import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { setActivePinia, createPinia } from "pinia";
import { useFileManagerStore } from "../../../stores/file-manager.js";
import { useAppStore } from "../../../stores/app.js";
import FileContentSearch from "./FileContentSearch.vue";
type SearchReply = { matches: Array<{ path: string; line: number; preview: string }>; partial: boolean };
const { showModal, close } = HTMLDialogElement.prototype;
beforeEach(() => {
  setActivePinia(createPinia());
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});
afterEach(() => {
  HTMLDialogElement.prototype.showModal = showModal;
  HTMLDialogElement.prototype.close = close;
  vi.restoreAllMocks();
});
async function setup() {
  const store = useFileManagerStore();
  store.setApi({
    fileList: async ({ relativePath }: { relativePath: string }) => ({
      path: relativePath,
      entries: relativePath ? [{ name: "a.ts", relativePath: relativePath + "/a.ts", kind: "file", size: 123 }] : [],
    }),
    filePreview: async () => ({ kind: "text", content: "needle" }),
    fileRead: async () => ({ content: "needle" }),
    fileGitStatus: async () => ({ isRepo: false, entries: {} }),
  } as never);
  await store.init("/repo");
  store.layoutMode = "commander";
  return { store, w: mount(FileContentSearch) };
}
it("groups content results safely and opens the match in the editor at its reported line", async () => {
  const search = vi.fn().mockResolvedValue({
    matches: [
      { path: "__proto__/a.ts", line: 12, preview: "needle" },
      { path: "__proto__/a.ts", line: 19, preview: "needle again" },
    ],
    partial: false,
  });
  vi.spyOn(useAppStore(), "getApi").mockReturnValue({ fileContentSearch: search } as never);
  const { w, store } = await setup();

  await w.get(".fc__content-search-open").trigger("click");
  await w.get('input[aria-label="Text to find"]').setValue("needle");
  await w.get(".fc__content-search form").trigger("submit");
  await flushPromises();
  expect(w.findAll(".fc__content-file")).toHaveLength(1);
  await w.findAll(".fc__content-file button")[1].trigger("click");
  await flushPromises();
  expect(store.layoutMode).toBe("editor");
  expect(store.activeTabPath).toBe("__proto__/a.ts");
  expect(store.editorRevealPosition?.line).toBe(19);
  expect(w.find(".fc__content-search").exists()).toBe(false);
  w.unmount();
});

it("clears in-flight results on root changes and ignores stale completion", async () => {
  let finish!: (value: SearchReply) => void;
  const search = vi.fn(
    () =>
      new Promise<SearchReply>((resolve) => {
        finish = resolve;
      }),
  );
  vi.spyOn(useAppStore(), "getApi").mockReturnValue({ fileContentSearch: search } as never);
  const { w, store } = await setup();
  await w.get(".fc__content-search-open").trigger("click");
  await w.get('input[aria-label="Text to find"]').setValue("needle");
  await w.get(".fc__content-search form").trigger("submit");
  await store.init("/new-root");
  expect(w.find(".fc__content-search").exists()).toBe(false);
  finish({ matches: [{ path: "old.txt", line: 1, preview: "stale" }], partial: false });
  await flushPromises();
  expect(w.text()).not.toContain("stale");
  w.unmount();
});
