import { mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import FileCommanderImageEditor from "./FileCommanderImageEditor.vue";
import { paintAnnotation } from "./image-annotations.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("maps pointer positions into the original image and exports the selected history as PNG", async () => {
  const strokeRect = vi.fn();
  const context = {
    beginPath: vi.fn(),
    clearRect: vi.fn(),
    drawImage: vi.fn(),
    restore: vi.fn(),
    save: vi.fn(),
    setTransform: vi.fn(),
    strokeRect,
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const exportSize = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (
    this: HTMLCanvasElement,
    callback,
    type,
  ) {
    exportSize(this.width, this.height, type);
    callback(new Blob(["annotated"], { type }));
  });

  let loaded: (() => void) | undefined;
  class MockImage {
    naturalWidth = 4000;
    naturalHeight = 2000;
    onload = () => {};
    set src(_url: string) {
      loaded = this.onload;
    }
  }
  vi.stubGlobal("Image", MockImage);
  const wrapper = mount(FileCommanderImageEditor, { props: { src: "blob:photo", name: "photo.jpg", busy: false } });
  try {
    loaded?.();
    await wrapper.vm.$nextTick();
    expect(wrapper.findAll("footer button").map((button) => button.text())).toEqual([
      "Save PNG file",
      "Copy to clipboard",
    ]);
    const canvas = wrapper.get("canvas");
    vi.spyOn(canvas.element, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 30, y: 100, width: 400, height: 200 }),
    );
    canvas.element.setPointerCapture = vi.fn();
    await canvas.trigger("pointerdown", { pointerId: 1, button: 0, clientX: 70, clientY: 120 });
    await canvas.trigger("pointerup", { pointerId: 1, button: 0, clientX: 230, clientY: 180 });
    expect(wrapper.emitted("dirty")).toEqual([[true]]);

    await canvas.trigger("keydown", { key: "z", ctrlKey: true });
    expect(wrapper.emitted("dirty")).toEqual([[true], [false]]);
    await canvas.trigger("keydown", { key: "z", ctrlKey: true, shiftKey: true });
    expect(wrapper.emitted("dirty")).toEqual([[true], [false], [true]]);

    await canvas.trigger("keydown", { key: "s", metaKey: true });
    expect(exportSize).toHaveBeenCalledWith(4000, 2000, "image/png");
    expect(strokeRect).toHaveBeenCalledWith(400, 200, 1600, 600);
    const file = wrapper.emitted<[File]>("save")?.[0][0];
    expect(file).toMatchObject({ name: "photo-marked.png", type: "image/png" });

    const editor = wrapper.vm as unknown as { markSaved: () => void };
    editor.markSaved();
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("dirty")?.at(-1)).toEqual([false]);
    await canvas.trigger("keydown", { key: "z", ctrlKey: true });
    expect(wrapper.emitted("dirty")?.at(-1)).toEqual([true]);
    await canvas.trigger("keydown", { key: "a" });
    expect(wrapper.get('[aria-keyshortcuts="A"]').attributes("aria-pressed")).toBe("true");
    const filename = wrapper.get("footer input");
    await filename.trigger("keydown", { key: "p" });
    expect(wrapper.get('[aria-keyshortcuts="P"]').attributes("aria-pressed")).toBe("false");
    await filename.trigger("keydown", { key: "c", ctrlKey: true });
    expect(wrapper.emitted("copy")).toBeUndefined();
    await canvas.trigger("keydown", { key: "c", ctrlKey: true });
    expect(wrapper.emitted<[Blob]>("copy")?.[0][0]).toMatchObject({ type: "image/png" });
  } finally {
    wrapper.unmount();
  }
});

it("applies highlight opacity once across the stroke", () => {
  const stroke = vi.fn();
  const context = {
    beginPath: vi.fn(),
    globalAlpha: 1,
    lineTo: vi.fn(),
    lineWidth: 1,
    moveTo: vi.fn(),
    restore: vi.fn(),
    save: vi.fn(),
    stroke,
  };
  paintAnnotation(context as unknown as CanvasRenderingContext2D, {
    tool: "highlight",
    color: "#ffff00",
    width: 4,
    points: [
      { x: 1, y: 1 },
      { x: 2, y: 2 },
      { x: 3, y: 2 },
    ],
  });
  expect(context.globalAlpha).toBe(0.32);
  expect(context.lineWidth).toBe(20);
  expect(context.lineTo).toHaveBeenCalledTimes(2);
  expect(stroke).toHaveBeenCalledTimes(1);
  expect(context.restore).toHaveBeenCalledOnce();
});
