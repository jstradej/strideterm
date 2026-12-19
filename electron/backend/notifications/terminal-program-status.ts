import { ProgramStatusAddon, type IProgramStatusRecord } from "@xterm/addon-program-status";
import type { Terminal } from "@xterm/xterm";
import type { TerminalProgramStatus } from "../../shared/types/state.js";

const PREFIX = "\x1b]7501;";
const MAX_PAYLOAD = 4087; // 4096 bytes including OSC introducer and ST
// A line break or cancellation byte aborts a malformed report. Never
// swallow the rest of the session if a producer omits its terminator.
const END = /[\x07\n\r\x18\x1a\x1b\x9c]/g;

// A dialog can be a child of a still-working program. Clearing just that child
// must reveal the parent again. No supplied label, command, id or message goes
// into the public session snapshot.
function summarize(records: readonly IProgramStatusRecord[]): TerminalProgramStatus | undefined {
  const blocked = records.findLast((record) => record.state === "blocked");
  if (blocked) return blocked.kind ?? "blocked";
  if (records.some((record) => record.state === "working")) return "working";
  return records.findLast((record) => record.state !== "idle")?.state ?? records.at(-1)?.state;
}

/**
 * One live PTY, independent of how many viewers render it. The addon owns the
 * protocol grammar, bounded record store and child/parent clear semantics.
 * Host just its synchronous parser registrations: running a second emulator
 * over all PTY data would allocate a screen and queue writes behind hooks.
 * No PTY input capability. In particular a query in a replay cannot type into
 * the shell or count as a user response.
 */
export class ProgramStatusStream {
  private addon?: ProgramStatusAddon;
  private report?: Parameters<Terminal["parser"]["registerOscHandler"]>[1];
  private pending = "";
  private skipping = false;
  private ignorePending = false;
  status?: TerminalProgramStatus;

  static mayStart(chunk: string): boolean {
    if (chunk.includes(PREFIX)) return true;
    const tail = chunk.slice(1 - PREFIX.length);
    const esc = tail.lastIndexOf("\x1b");
    return esc >= 0 && PREFIX.startsWith(tail.slice(esc));
  }

  private attach(): ProgramStatusAddon {
    const addon = new ProgramStatusAddon();
    const parser: Pick<Terminal["parser"], "registerOscHandler" | "registerEscHandler"> = {
      registerOscHandler: (id, handler) => {
        if (id === 7501) this.report = handler;
        return {
          dispose: () => {
            this.report = undefined;
          },
        };
      },
      // RIS is handled directly below, including across chunk boundaries.
      registerEscHandler: () => ({ dispose() {} }),
    };
    addon.activate({ parser } as Terminal);
    this.addon = addon;
    return addon;
  }

  /** Return ONLY the bytes for existing detectors. The actual PTY stream and replay stay intact. */
  feed(chunk: string, enabled = true): string {
    if (!this.pending && !this.skipping && !ProgramStatusStream.mayStart(chunk) && !chunk.includes("\x1bc"))
      return chunk;
    // Regardless of the display preference, an OSC terminator is not a
    // standalone bell. Keep filtering it out of the old notification path.
    const text = this.pending + chunk;
    this.pending = "";
    let out = "";
    let start = 0;
    while (start < text.length) {
      const index = this.skipping ? start : text.indexOf("\x1b", start);
      if (index < 0) break;
      if (!this.skipping && !text.startsWith(PREFIX, index)) {
        if (text.length - index < PREFIX.length && PREFIX.startsWith(text.slice(index))) {
          this.pending = text.slice(index);
          this.ignorePending ||= !enabled;
          return out + text.slice(start, index);
        }
        this.ignorePending = false;
        if (this.addon && text.startsWith("\x1bc", index)) {
          this.addon.clear();
          this.status = undefined;
        }
        out += text.slice(start, index + 1);
        start = index + 1;
        continue;
      }

      out += text.slice(start, index);
      const body = this.skipping ? index : index + PREFIX.length;
      END.lastIndex = body;
      const end = END.exec(text)?.index ?? text.length;
      const terminator = text.charAt(end);
      const esc = terminator === "\x1b";
      if (end === text.length || (esc && end + 1 === text.length)) {
        // Never accumulate an unterminated or deliberately oversized payload.
        this.skipping ||= end - body > MAX_PAYLOAD;
        this.ignorePending ||= !enabled;
        this.pending = this.skipping ? (esc ? "\x1b" : "") : text.slice(index);
        return out;
      }
      const st = esc && text[end + 1] === "\\";
      const complete = st || terminator === "\x07" || terminator === "\x9c";
      if (enabled && complete && !this.ignorePending && !this.skipping && end - body <= MAX_PAYLOAD) {
        const payload = text.slice(body, end);
        if (payload !== "?") {
          const addon = this.addon ?? this.attach();
          // The pinned addon handles reports synchronously.
          void this.report?.(payload);
          this.status = summarize(addon.records);
        }
      }
      this.skipping = false;
      this.ignorePending = false;
      // An unexpected ESC cancels the malformed frame and starts another sequence.
      start = end + (st ? 2 : esc || terminator === "\n" || terminator === "\r" ? 0 : 1);
    }
    return out + text.slice(start);
  }

  // Hook boundaries and opt-out retire records immediately. Finish consuming
  // any split frame, without adopting it in the next turn.
  forget(): void {
    this.ignorePending = !!this.pending;
    this.addon?.clear();
    this.status = undefined;
  }

  dispose(): void {
    this.addon?.dispose();
    this.ignorePending = false;
    this.addon = undefined;
    this.pending = "";
    this.skipping = false;
    this.status = undefined;
  }
}
