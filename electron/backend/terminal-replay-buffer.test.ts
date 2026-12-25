import { describe, test, expect } from "vitest";
import { TerminalReplayStore } from "./terminal-replay-buffer.js";

describe("TerminalReplayStore", () => {
  test.each([0, 4, 1024])("tracks possible queries independently of retained history (%i bytes)", (limit) => {
    const store = new TerminalReplayStore(limit);
    store.append("s", "hello\r\n");
    expect(store.lastQuerySeq("s")).toBe(0);
    store.append("s", "\x1b[6");
    const end = store.append("s", "n");
    store.append("s", "plain text after query");
    store.append("s", "\x1b[32mgreen\x1b[0m\r\n\x1b[3;4H");
    expect(store.lastQuerySeq("s")).toBe(end);
    const c1 = store.append("s", "\x9b5n");
    expect(store.lastQuerySeq("s")).toBe(c1);
    store.clear("s");
    expect(store.lastQuerySeq("s")).toBe(0);
    expect(store.append("s", "text")).toBe(c1 + 1);
    expect(store.lastQuerySeq("s")).toBe(0);
  });

  test.each([
    "\x1b[c",
    "\x1b[?25$p",
    "\x1b[>q",
    "\x1b[18t",
    "\x1b[?u",
    "\x1b[?2;1S",
    "\x1b]11;?\x07",
    "\x1bP$qm\x1b\\",
    "\x1b_Gi=1,a=q;AA==\x1b\\",
  ])("keeps the last possible query across formatting for %j", (query) => {
    const store = new TerminalReplayStore(0);
    store.append("s", query.slice(0, -1));
    const seq = store.append("s", query.slice(-1));
    store.append("s", "\x1b[2J\x1b[0m");
    expect(store.lastQuerySeq("s")).toBe(seq);
  });

  test("sequence numbers increase independently per session", () => {
    const store = new TerminalReplayStore(1024);
    expect(store.append("ws:a", "x")).toBe(1);
    expect(store.append("ws:a", "y")).toBe(2);
    expect(store.append("ws:b", "z")).toBe(1);
    expect(store.append("ws:a", "w")).toBe(3);
    expect(store.append("ws:b", "q")).toBe(2);
  });

  test("snapshot returns concatenated data and the newest seq as throughSeq", () => {
    const store = new TerminalReplayStore(1024);
    store.append("ws:a", "hello ");
    store.append("ws:a", "world");
    expect(store.snapshot("ws:a")).toEqual({ data: "hello world", throughSeq: 2 });
  });

  test("unknown session snapshots to empty with throughSeq 0", () => {
    const store = new TerminalReplayStore(1024);
    expect(store.snapshot("nope")).toEqual({ data: "", throughSeq: 0 });
  });

  test("eviction removes whole chunks from the head, never splitting", () => {
    const store = new TerminalReplayStore(10);
    store.append("s", "aaaa"); // 4 bytes
    store.append("s", "bbbb"); // 8 bytes total
    store.append("s", "cccc"); // 12 > 10 → evict "aaaa"
    const snap = store.snapshot("s");
    expect(snap.data).toBe("bbbbcccc"); // whole chunks only, no partial "aa"
    expect(snap.throughSeq).toBe(3);
  });

  test("stays bounded and correct across many small appends at the cap (head-index ring)", () => {
    // Regression: eviction used Array.shift() (O(n) per append) once the buffer
    // filled. The head-index ring must keep the store bounded AND keep the
    // newest content over thousands of appends without the array growing without
    // bound. 10-byte budget, single-char chunks → at most 10 live chars.
    const store = new TerminalReplayStore(10);
    for (let i = 0; i < 5000; i++) {
      store.append("s", String.fromCharCode(97 + (i % 26)));
    }
    const snap = store.snapshot("s");
    expect(Buffer.byteLength(snap.data, "utf8")).toBeLessThanOrEqual(10);
    expect(snap.throughSeq).toBe(5000);
    // The tail must be the last 10 characters appended, in order.
    const expected = Array.from({ length: 10 }, (_, k) => String.fromCharCode(97 + ((5000 - 10 + k) % 26))).join("");
    expect(snap.data).toBe(expected);
  });

  test("counts UTF-8 bytes, not code units", () => {
    // "é" is 2 UTF-8 bytes; budget 5 holds two of them but not three.
    const store = new TerminalReplayStore(5);
    store.append("s", "é"); // 2 bytes
    store.append("s", "é"); // 4 bytes
    store.append("s", "é"); // 6 > 5 → evict head
    expect(store.snapshot("s").data).toBe("éé");
  });

  test("evicts a lone newest chunk that alone exceeds the budget (never split)", () => {
    const store = new TerminalReplayStore(4);
    store.append("s", "aa");
    store.append("s", "this-single-chunk-is-way-over-budget");
    // Plan v2: chunks are never split. A lone chunk larger than the whole budget
    // is evicted entirely rather than truncated, so replay never begins partway
    // through an ANSI sequence. The store is left empty; the seq counter advances.
    const snap = store.snapshot("s");
    expect(snap.data).toBe("");
    expect(snap.throughSeq).toBe(2);
    expect(Buffer.byteLength(snap.data, "utf8")).toBeLessThanOrEqual(4);
  });

  test("restores DEC modes at a whole-chunk eviction boundary within the byte cap", () => {
    const store = new TerminalReplayStore(96);
    const setup = "\u001b[?1049h\u001b[?1000h\u001b[?1006h\u001b[?1h\u001b[?2004h";
    store.append("s", setup);
    store.append("s", "a".repeat(48));
    store.append("s", "b".repeat(48));

    const snapshot = store.snapshot("s");
    expect(snapshot.data.startsWith("\u001b[?1049h\u001b[?1h\u001b[?1000h\u001b[?1006h\u001b[?2004h")).toBe(true);
    expect(snapshot.data.endsWith("b".repeat(48))).toBe(true);
    expect(Buffer.byteLength(snapshot.data, "utf8")).toBeLessThanOrEqual(96);
    expect(snapshot.throughSeq).toBe(3);
  });

  test("keeps mode transitions in retained output after the boundary preamble", () => {
    const store = new TerminalReplayStore(72);
    store.append("s", "\u001b[?1049h\u001b[?1003h");
    store.append("s", "x".repeat(55));
    store.append("s", "\u001b[?1049l\u001b[?1003lTAIL");

    const snapshot = store.snapshot("s");
    expect(snapshot.data.startsWith("\u001b[?1049h\u001b[?1003h")).toBe(true);
    expect(snapshot.data).toContain("\u001b[?1049l\u001b[?1003lTAIL");
  });

  test("advances fragmented CSI state across evicted chunks without replaying a suffix", () => {
    const store = new TerminalReplayStore(20);
    store.append("s", "\u001b[?1049");
    store.append("s", "hVISIBLE");
    store.append("s", "t".repeat(12));

    const snapshot = store.snapshot("s");
    expect(snapshot.data.startsWith("\u001b[?1049h")).toBe(true);
    expect(snapshot.data).not.toContain("hVISIBLE");
    expect(snapshot.data.endsWith("t".repeat(12))).toBe(true);
  });

  test("processes ESC out of evicted OSC and DCS strings like xterm", () => {
    const store = new TerminalReplayStore(24);
    store.append("s", "\u001b]0;title-\u001b[?1049h\u0007");
    store.append("s", "x".repeat(24));

    expect(store.snapshot("s").data).toBe("\u001b[?1049h");

    const dcs = new TerminalReplayStore(12);
    dcs.append("s", "\u001bPignored\u001b[?1003h\u001b\\");
    dcs.append("s", "z".repeat(12));
    expect(dcs.snapshot("s").data).toBe("\u001b[?1003h");
  });

  test("RIS and DECSTR reset the modes that xterm resets", () => {
    const decstr = new TerminalReplayStore(40);
    decstr.append("s", "\u001b[?1h\u001b[?66h\u001b[?1004h\u001b[?2004h");
    decstr.append("s", "\u001b[!p");
    decstr.append("s", "r".repeat(32));
    expect(decstr.snapshot("s").data).toBe("r".repeat(32));

    const ris = new TerminalReplayStore(34);
    ris.append("s", "\u001b[?1049h\u001b[?1003h");
    ris.append("s", "\u001bc");
    ris.append("s", "q".repeat(28));
    expect(ris.snapshot("s").data).toBe("q".repeat(28));
  });

  test("assigns a seq even when storage is disabled (maxBytes 0)", () => {
    const store = new TerminalReplayStore(0);
    expect(store.append("s", "x")).toBe(1);
    expect(store.append("s", "y")).toBe(2);
    // Nothing is stored, but the counter still advances so live-frame ordering
    // stays well-defined regardless of the byte budget.
    expect(store.snapshot("s")).toEqual({ data: "", throughSeq: 2 });
  });

  test("tracks whether the app asked for focus reports, even with replay storage disabled", () => {
    const store = new TerminalReplayStore(0);
    expect(store.isFocusReportingEnabled("s")).toBe(false);
    store.append("s", "\u001b[?10");
    store.append("s", "04h");
    expect(store.isFocusReportingEnabled("s")).toBe(true);
    store.append("s", "\u001b[?1004l");
    expect(store.isFocusReportingEnabled("s")).toBe(false);
  });

  test("tracks live bracketed-paste mode across chunks, resets, and disabled replay storage", () => {
    const store = new TerminalReplayStore(0);
    expect(store.isBracketedPasteEnabled("s")).toBe(false);
    store.append("s", "\u001b[?20");
    expect(store.isBracketedPasteEnabled("s")).toBe(false);
    store.append("s", "04h");
    expect(store.isBracketedPasteEnabled("s")).toBe(true);
    store.append("s", "\u001b[?1049h");
    expect(store.isBracketedPasteEnabled("s")).toBe(true);
    store.append("s", "\u001b[?2004l");
    expect(store.isBracketedPasteEnabled("s")).toBe(false);

    store.append("s", "\u001b[?2004h");
    expect(store.isBracketedPasteEnabled("s")).toBe(true);
    store.append("s", "\u001b[!p");
    expect(store.isBracketedPasteEnabled("s")).toBe(false);
    store.append("s", "\u001b[?2004h");
    store.append("s", "\u001bc");
    expect(store.isBracketedPasteEnabled("s")).toBe(false);

    store.append("s", "\u001b[?2004h");
    store.clear("s");
    expect(store.isBracketedPasteEnabled("s")).toBe(false);
    store.append("s", "\u001b[?2004h");
    store.delete("s");
    expect(store.isBracketedPasteEnabled("s")).toBe(false);
  });

  test("clear() empties output but keeps the counter (restart continuity)", () => {
    const store = new TerminalReplayStore(1024);
    store.append("s", "old-gen");
    expect(store.snapshot("s").throughSeq).toBe(1);
    store.clear("s");
    expect(store.snapshot("s")).toEqual({ data: "", throughSeq: 1 });
    // New generation continues the counter so old throughSeq can't shadow it.
    expect(store.append("s", "new-gen")).toBe(2);
    expect(store.snapshot("s")).toEqual({ data: "new-gen", throughSeq: 2 });
  });

  test("delete() drops output and the counter (destroy)", () => {
    const store = new TerminalReplayStore(1024);
    store.append("s", "data");
    store.delete("s");
    expect(store.snapshot("s")).toEqual({ data: "", throughSeq: 0 });
    expect(store.append("s", "fresh")).toBe(1); // counter reset after destroy
  });

  test("deleteWorkspace() drops only sessions under that workspace prefix", () => {
    const store = new TerminalReplayStore(1024);
    store.append("ws1:a", "1a");
    store.append("ws1:b", "1b");
    store.append("ws2:a", "2a");
    store.deleteWorkspace("ws1");
    expect(store.snapshot("ws1:a").data).toBe("");
    expect(store.snapshot("ws1:b").data).toBe("");
    expect(store.snapshot("ws2:a").data).toBe("2a");
  });
});

describe("TerminalReplayStore.update (delta replay)", () => {
  const claimAt = (store: TerminalReplayStore, id: string) => {
    const full = store.update(id);
    return { epoch: full.epoch!, seq: full.throughSeq };
  };

  test("returns only what was added after the claim, without a mode preamble", () => {
    const store = new TerminalReplayStore(1024);
    store.append("s", "\x1b[?1049hfirst");
    const have = claimAt(store, "s");
    store.append("s", "second");
    store.append("s", "third");
    expect(store.update("s", have)).toEqual({
      data: "secondthird",
      throughSeq: 3,
      epoch: have.epoch,
      delta: true,
      fromSeq: 1,
    });
  });

  test("an up-to-date claim gets an empty delta", () => {
    const store = new TerminalReplayStore(1024);
    store.append("s", "a");
    expect(store.update("s", claimAt(store, "s"))).toMatchObject({ data: "", delta: true, throughSeq: 1 });
  });

  test("a claim survives eviction of what it already has, and no further", () => {
    const store = new TerminalReplayStore(10);
    store.append("s", "aaaa");
    const first = claimAt(store, "s");
    store.append("s", "bbbb");
    const second = claimAt(store, "s");
    store.append("s", "cccc"); // evicts "aaaa": both claims already hold it
    expect(store.update("s", first)).toMatchObject({ delta: true, data: "bbbbcccc" });
    store.append("s", "dddd"); // evicts "bbbb": the first claim now has a hole
    expect(store.update("s", first).delta).toBeUndefined();
    expect(store.update("s", second)).toMatchObject({ delta: true, data: "ccccdddd" });
  });

  test("an over-budget chunk and disabled storage both count as evicted", () => {
    for (const limit of [0, 4]) {
      const store = new TerminalReplayStore(limit);
      store.append("s", "ok");
      const have = claimAt(store, "s");
      store.append("s", "far too long");
      expect(store.update("s", have).delta).toBeUndefined();
    }
  });

  test("clear, delete-and-recreate and another store instance all end the epoch", () => {
    const store = new TerminalReplayStore(1024);
    store.append("s", "a");
    const have = claimAt(store, "s");
    store.clear("s");
    store.append("s", "b");
    expect(store.update("s", have)).toMatchObject({ data: "b", throughSeq: 2 });
    expect(store.update("s", have).delta).toBeUndefined();

    const beforeDelete = claimAt(store, "s");
    store.delete("s");
    store.append("s", "c");
    store.append("s", "d");
    expect(store.update("s", beforeDelete).delta).toBeUndefined();

    const restarted = new TerminalReplayStore(1024);
    restarted.append("s", "a");
    restarted.append("s", "b");
    expect(restarted.update("s", have).delta).toBeUndefined();
  });

  test("a claim ahead of the store, a non-integer one and an unknown session get a full answer", () => {
    const store = new TerminalReplayStore(1024);
    store.append("s", "a");
    const { epoch } = claimAt(store, "s");
    for (const seq of [2, 0.5, Number.NaN]) expect(store.update("s", { epoch, seq }).delta).toBeUndefined();
    expect(store.update("nope", { epoch, seq: 0 })).toEqual({ data: "", throughSeq: 0 });
  });
});
