import { vi } from "vitest";

// xterm 6.1 measures glyph widths on a 2D canvas even with the DOM renderer.
// jsdom has no canvas backend. Keep the actual terminal, parser and buffer.
export function stubXtermCanvas() {
  const context = {
    measureText: (text: string) => ({ width: text.length * 8 }),
  } as CanvasRenderingContext2D;
  const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context);
  return () => spy.mockRestore();
}
