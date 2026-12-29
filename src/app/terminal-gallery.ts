import type { TerminalView } from "./terminal-controller.js";

type ImageSource = HTMLImageElement | HTMLCanvasElement;
export interface TerminalGallery {
  images: ImageSource[];
  index: number;
}

// The public Sixel API exposes cells, not a list of images. Only scan on open,
// around the viewport for unusually large user-configured scrollback buffers.
const MAX_SCAN_CELLS = 1_000_000;

export function terminalGallery(view: TerminalView, selected: ImageSource): TerminalGallery {
  const { term, kitty, sixel } = view;
  const placements: { source: ImageSource; line: number; column: number }[] = kitty?.placements() ?? [];
  if (sixel) {
    const { length, viewportY } = term.buffer.active;
    const rows = Math.max(term.rows, Math.floor(MAX_SCAN_CELLS / term.cols));
    const first = Math.max(0, Math.min(length - rows, viewportY - Math.floor((rows - term.rows) / 2)));
    const end = Math.min(length, first + rows);
    // Each tile of a Sixel points to the same original canvas.
    const seen = new Set<HTMLCanvasElement>();
    for (let line = first; line < end; line++) {
      for (let column = 0; column < term.cols; column++) {
        const source = sixel.getImageAtBufferCell(column, line);
        if (!source || seen.has(source)) continue;
        seen.add(source);
        placements.push({ source, line, column });
      }
    }
  }
  placements.sort((a, b) => a.line - b.line || a.column - b.column);
  const index = placements.findIndex(({ source }) => source === selected);
  if (index < 0) return { images: [selected], index: 0 };
  // Kitty drops the src when evicting an image. A detached clone retains the
  // validated PNG data URL without allocating a canvas for every picture.
  const images = placements.map(({ source }) =>
    source instanceof HTMLImageElement ? (source.cloneNode(false) as HTMLImageElement) : source,
  );
  return { images, index };
}
