// Window titles (OSC 0 / OSC 2) from raw PTY chunks. It runs on every chunk, so output without an OSC costs one
// indexOf.

/** An unfinished sequence longer than this is not a title (an OSC 52 clipboard write, say) and is dropped. */
const MAX_PENDING = 2048;
// BEL, C1 ST and ESC can end an OSC; CAN, SUB, CR and LF abort it.
const END_RE = /[\u0007\u009c\u001b\u0018\u001a\r\n]/gu;

export class TerminalTitleStream {
  private pending = "";

  /** The last title completed by this chunk ("" for an empty one), or undefined when none was. */
  feed(chunk: string): string | undefined {
    const data = this.pending ? this.pending + chunk : chunk;
    this.pending = "";
    let title: string | undefined;
    let from = 0;
    for (let start = data.indexOf("\u001b]"); start >= 0; start = data.indexOf("\u001b]", from)) {
      END_RE.lastIndex = start + 2;
      const end = END_RE.exec(data);
      const splitTerminator = end?.[0] === "\u001b" && end.index === data.length - 1;
      if (!end || splitTerminator) {
        if (data.length - start <= MAX_PENDING) this.pending = data.slice(start);
        return title;
      }
      const stringTerminator = end[0] === "\u001b" && data[end.index + 1] === "\\";
      if (!stringTerminator && end[0] !== "\u0007" && end[0] !== "\u009c") {
        // Aborted. A stray ESC may itself start the next sequence.
        from = end.index;
        continue;
      }
      const body = data.slice(start + 2, end.index);
      if (body.startsWith("0;") || body.startsWith("2;")) title = body.slice(2);
      from = end.index + (stringTerminator ? 2 : 1);
    }
    // The chunk may end between ESC and "]".
    if (from < data.length && data.endsWith("\u001b")) this.pending = "\u001b";
    return title;
  }
}
