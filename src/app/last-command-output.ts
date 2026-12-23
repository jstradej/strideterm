import type { IMarker, Terminal } from "@xterm/xterm";
import { contentEndColumn, MAX_SNAPSHOT_CHARS } from "./terminal-text-snapshot.js";

// Use xterm's parser rather than raw PTY frames: OSC markers may span writes
// and the buffer has already applied ANSI styling and carriage-return edits.
export function trackLastCommandOutput(term: Terminal) {
  let start: { marker: IMarker; column: number } | undefined;
  let output = "";
  function reset() {
    start?.marker.dispose();
    start = undefined;
    output = "";
  }
  function capture({ marker, column }: NonNullable<typeof start>) {
    const buffer = term.buffer.active;
    if (marker.isDisposed || marker.line < 0 || buffer.type !== "normal") return "";
    const end = buffer.baseY + buffer.cursorY;
    if (end < marker.line || (end === marker.line && buffer.cursorX <= column)) return "";
    const parts: string[] = [];
    let length = 0;
    for (let row = marker.line; row <= end; row++) {
      const line = buffer.getLine(row);
      if (!line) return "";
      const wraps = row < end && buffer.getLine(row + 1)?.isWrapped;
      const last = row === end ? buffer.cursorX : wraps ? contentEndColumn(line, term.cols) : term.cols;
      const text = line.translateToString(!wraps, row === marker.line ? column : 0, last);
      // PowerShell can emit C at the end of the command line before Enter is echoed.
      if (row === marker.line && column > 0 && !text && row < end && !wraps) continue;
      length += text.length + 1;
      if (length > MAX_SNAPSHOT_CHARS) return "";
      parts.push(text);
      if (row < end && !wraps) parts.push("\n");
    }
    const result = parts.join("").replace(/\n$/, "");
    return result.trim() ? result : "";
  }
  const handler = term.parser.registerOscHandler(133, (data) => {
    const kind = data.split(";", 1)[0];
    if (kind === "C") {
      output = "";
      start?.marker.dispose();
      start = undefined;
      if (term.buffer.active.type === "normal") {
        const marker = term.registerMarker(0);
        if (marker) start = { marker, column: term.buffer.active.cursorX };
      }
    } else if (kind === "D" && start) {
      // Freeze before the next prompt can overwrite a final unterminated line.
      output = capture(start);
      start.marker.dispose();
      start = undefined;
    } else if (kind === "A" && start) {
      // A new shell prompt without a completion marker is not a valid range.
      reset();
    }
    return false;
  });
  return {
    read: () => output,
    reset,
    dispose() {
      handler?.dispose();
      reset();
    },
  };
}
