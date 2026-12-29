import type { IMarker, Terminal } from "@xterm/xterm";

// Codex uses direct, chunked PNG uploads and one cursor placement per id.
// Never open a path, shared memory object or URL supplied by a terminal.
const MAX_BASE64 = 12 * 1024 * 1024;
const MAX_BYTES = 48 * 1024 * 1024;
const MAX_IMAGES = 64;
type Placement = {
  marker: IMarker;
  buffer: string;
  x: number;
  cols: number;
  rows: number;
};
type Entry = { img: HTMLImageElement; bytes: number; placement?: Placement };
type Upload = { id: number; cols: number; rows: number; data: string };

function pngBytes(data: string): number {
  if (data.length < 44 || data.length > MAX_BASE64 || !/^iVBORw0KGgoAAAANSUhEUg[A-Za-z0-9+/]{10}/.test(data)) return 0;
  const header = new DataView(Uint8Array.from(atob(data.slice(0, 32)), (c) => c.charCodeAt(0)).buffer);
  const w = header.getUint32(16);
  const h = header.getUint32(20);
  if (!w || !h || w > 8192 || h > 8192 || w * h > 8388608) return 0;
  return w * h * 4 + data.length;
}

export function attachKittyImages(term: Terminal) {
  const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
  if (!screen) return;
  const layer = document.createElement("div");
  layer.className = "terminal-kitty-images";
  layer.style.cssText = "position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:3";
  const entries = new Map<number, Entry>();
  let total = 0;
  let upload: Upload | undefined;
  let tail = "";

  function render() {
    if (!entries.size) return;
    const active = term.buffer.active;
    for (const entry of entries.values()) {
      const p = entry.placement;
      if (!p) continue;
      const y = p.marker.line - active.viewportY;
      const visible = !p.marker.isDisposed && active.type === p.buffer && y < term.rows && y + p.rows > 0;
      const style = entry.img.style;
      style.display = visible ? "block" : "none";
      if (!visible) continue;
      style.left = `${(100 * p.x) / term.cols}%`;
      style.top = `${(100 * y) / term.rows}%`;
      style.width = `${(100 * p.cols) / term.cols}%`;
      style.height = `${(100 * p.rows) / term.rows}%`;
    }
  }

  function remove(id: number, forget: boolean) {
    const entry = entries.get(id);
    if (!entry) return;
    entry.img.remove();
    entry.placement?.marker.dispose();
    entry.placement = undefined;
    if (forget) {
      entries.delete(id);
      total -= entry.bytes;
      entry.img.onerror = null;
      entry.img.removeAttribute("src");
    }
    if (!layer.childElementCount) layer.remove();
  }

  function place(id: number, cols: number, rows: number) {
    const entry = entries.get(id);
    if (
      !entry ||
      !Number.isInteger(cols) ||
      !Number.isInteger(rows) ||
      cols < 1 ||
      rows < 1 ||
      cols > 65535 ||
      rows > 65535
    )
      return;
    const active = term.buffer.active;
    entry.placement?.marker.dispose();
    entry.placement = { marker: term.registerMarker(), buffer: active.type, x: active.cursorX, cols, rows };
    if (!layer.parentNode) screen?.append(layer);
    layer.append(entry.img);
    render();
  }

  function accept(command: string) {
    const split = command.indexOf(";");
    if (split < 0 || split > 256 || command.length > 4608) {
      upload = undefined;
      return;
    }
    const fields = Object.fromEntries(
      command
        .slice(0, split)
        .split(",")
        .map((token) => token.split("=")),
    );
    const part = command.slice(split + 1);
    const id = Number(fields.i);
    const cols = Number(fields.c);
    const rows = Number(fields.r);
    const previous = upload;
    upload = undefined;
    if (fields.a) {
      if (!Number.isInteger(id) || id < 1 || id > 0xffffffff) return;
      if (fields.a === "d" && (fields.d === "i" || fields.d === "I")) return remove(id, fields.d === "I");
      if (fields.a === "p" && fields.C === "1") return place(id, cols, rows);
      if (fields.a !== "T" || fields.t !== "d" || fields.f !== "100" || fields.C !== "1" || fields.U || fields.o)
        return;
    } else if (!previous || Object.keys(fields).some((key) => key !== "m" && key !== "q")) return;
    if (fields.m !== undefined && fields.m !== "0" && fields.m !== "1") return;
    if (fields.m === "1" && part.includes("=")) return;
    const current = fields.a ? { id, cols, rows, data: "" } : previous;
    if (!current || !/^[A-Za-z0-9+/]+={0,2}$/.test(part) || current.data.length + part.length > MAX_BASE64) return;
    current.data += part;
    if (fields.m === "1") {
      upload = current;
      return;
    }
    const bytes = pngBytes(current.data);
    if (!bytes || bytes > MAX_BYTES) return;
    remove(current.id, true);
    while (entries.size >= MAX_IMAGES || total + bytes > MAX_BYTES) remove(entries.keys().next().value!, true);
    const img = document.createElement("img");
    img.alt = "";
    img.style.cssText = "position:absolute;max-width:none;max-height:none;object-fit:contain";
    img.onerror = () => {
      if (entries.get(current.id)?.img === img) remove(current.id, true);
    };
    img.src = "data:image/png;base64," + current.data;
    entries.set(current.id, { img, bytes });
    total += bytes;
    place(current.id, current.cols, current.rows);
  }

  function reset() {
    tail = "";
    upload = undefined;
    for (const id of entries.keys()) remove(id, true);
  }

  function imageAt(clientX: number, clientY: number) {
    // Test front to back and exclude the empty parts of an object-fit:contain placement.
    for (let node = layer.lastElementChild; node; node = node.previousElementSibling) {
      if (!(node instanceof HTMLImageElement) || node.style.display === "none" || !node.naturalWidth) continue;
      const box = node.getBoundingClientRect();
      const scale = Math.min(box.width / node.naturalWidth, box.height / node.naturalHeight);
      if (
        Math.abs(clientX - box.left - box.width / 2) < (node.naturalWidth * scale) / 2 &&
        Math.abs(clientY - box.top - box.height / 2) < (node.naturalHeight * scale) / 2
      )
        return node;
    }
  }

  // xterm 6 ignores APC. Translate just the Kitty introducer to an internal
  // DCS so xterm delivers each command in order at the actual cursor position.
  const subscriptions = [
    term.parser.registerDcsHandler({ intermediates: "+", final: "z" }, (data) => {
      accept(data);
      return true;
    }),
    term.parser.registerEscHandler({ final: "c" }, () => {
      reset();
      return false;
    }),
    term.parser.registerCsiHandler({ final: "J" }, (params) => {
      if (params[0] === 2)
        for (const [id, entry] of entries) {
          if (entry.placement?.buffer === term.buffer.active.type) remove(id, false);
        }
      return false;
    }),
    term.onScroll(render),
    term.onResize(render),
    term.buffer.onBufferChange(render),
    term.onWriteParsed(render),
  ];
  return {
    imageAt,
    placements() {
      const result = [];
      for (const { img, placement } of entries.values()) {
        if (
          !placement ||
          placement.marker.isDisposed ||
          placement.buffer !== term.buffer.active.type ||
          !img.naturalWidth
        )
          continue;
        result.push({ source: img, line: placement.marker.line, column: placement.x });
      }
      return result;
    },
    encode(data: string) {
      if (!tail && !data.includes("\x1b_") && !data.endsWith("\x1b")) return data;
      const input = tail + data;
      const keep = input.endsWith("\x1b_") ? 2 : input.endsWith("\x1b") ? 1 : 0;
      tail = keep ? input.slice(-keep) : "";
      return (keep ? input.slice(0, -keep) : input).replaceAll("\x1b_G", "\x1bP+z");
    },
    reset,
    dispose() {
      reset();
      for (const sub of subscriptions) sub.dispose();
    },
  };
}
