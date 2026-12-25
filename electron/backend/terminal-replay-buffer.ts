/**
 * Bounded per-session terminal replay store.
 *
 * Replaces the single concatenated-string buffer with a chunk ring that keeps
 * a monotonically increasing sequence number per session. The sequence lets a
 * remote client order a replay snapshot against the live frames that follow it
 * (see .Private/plan-terminal-stream-backpressure-v2.md): the client ignores
 * any live frame whose `seq <= throughSeq` as a defensive duplicate guard, and
 * a gap can never appear because the subscribe handshake snapshots the buffer
 * and starts live delivery in one synchronous step (no `await` between them).
 *
 * Eviction drops whole chunks from the head and never splits a chunk (plan v2:
 * "never split a chunk at a character offset"). A single chunk that alone
 * exceeds the whole budget is evicted entirely — leaving the store empty rather
 * than truncated — so the store is strictly bounded by `maxBytes` at all times
 * and a replay never begins partway through an ANSI escape sequence.
 */

import { randomUUID } from "node:crypto";
import {
  defaultBoundaryState,
  feedControlState,
  replayPreamble,
  type ReplayBoundaryState,
} from "../shared/terminal-replay-state.js";
import type { TerminalReplayClaim } from "../shared/ipc-bridge.js";

export interface TerminalReplaySnapshot {
  /** Concatenated stored output, oldest chunk first. */
  data: string;
  /** Sequence of the newest chunk (0 when nothing has been recorded yet). */
  throughSeq: number;
}

/** Answer to a renderer that opted into delta replay. */
export interface TerminalReplayUpdate extends TerminalReplaySnapshot {
  /** Identifies one history of a session, renewed by `clear`; absent for a session with no record. */
  epoch?: string;
  /** Set when `data` holds only the output after `fromSeq`, to be appended without a reset. */
  delta?: true;
  fromSeq?: number;
}

interface ReplayChunk {
  seq: number;
  data: string;
  bytes: number;
}

interface SessionReplay {
  chunks: ReplayChunk[];
  /** Index of the oldest live chunk in `chunks`; entries before it are evicted
   *  but not yet spliced out (see the compaction note in `append`). */
  head: number;
  bytes: number;
  /** Last assigned sequence number. */
  seq: number;
  /**
   * Random per history and renewed by `clear`, so no two histories of an id share one. Deliberately
   * not a counter: a renderer confined to one profile could read other profiles' activity off it.
   */
  epoch: string;
  /** Newest sequence whose output is no longer retained; a delta from before it would have a hole. */
  evictedThroughSeq: number;
  /** Latest output that could elicit an emulator reply, including a split escape sequence. */
  lastQuerySeq: number;
  /** Parser and terminal modes immediately before the oldest retained chunk. */
  boundary: ReplayBoundaryState;
  /** Parser and terminal modes at the end of all output, independent of replay eviction. */
  current: ReplayBoundaryState;
}

export class TerminalReplayStore {
  private readonly sessions = new Map<string, SessionReplay>();
  private readonly maxBytes: number;

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(0, maxBytes || 0);
  }

  /**
   * Record a chunk and return the sequence number assigned to it. The sequence
   * is assigned even when storage is disabled (`maxBytes === 0`) or the chunk
   * is evicted immediately, so live-frame ordering stays well-defined
   * regardless of the byte budget.
   */
  append(sessionId: string, data: string): number {
    if (!sessionId) return 0;
    let entry = this.sessions.get(sessionId);
    if (!entry) {
      entry = {
        chunks: [],
        head: 0,
        bytes: 0,
        seq: 0,
        epoch: randomUUID(),
        evictedThroughSeq: 0,
        lastQuerySeq: 0,
        boundary: defaultBoundaryState(),
        current: defaultBoundaryState(),
      };
      this.sessions.set(sessionId, entry);
    }
    const seq = ++entry.seq;
    if (data && feedControlState(entry.current, data)) entry.lastQuerySeq = seq;
    if (!data) return seq;
    if (!this.maxBytes) {
      entry.evictedThroughSeq = seq;
      return seq;
    }
    const bytes = Buffer.byteLength(data, "utf8");
    entry.chunks.push({ seq, data, bytes });
    entry.bytes += bytes;
    // Evict whole chunks from the head until within budget. Eviction advances a
    // head index instead of Array.shift() so a noisy session pinned at the byte
    // cap stays O(1) amortized per append rather than O(n) re-indexing the whole
    // array on every small chunk. Chunks are never split: a lone chunk that
    // alone exceeds the budget is evicted entirely (leaving the store empty)
    // rather than truncated, so a replay never begins partway through an ANSI
    // escape sequence. The seq counter still advances.
    while (
      entry.head < entry.chunks.length &&
      entry.bytes + Buffer.byteLength(replayPreamble(entry.boundary), "utf8") > this.maxBytes
    ) {
      const evicted = entry.chunks[entry.head];
      feedControlState(entry.boundary, evicted.data);
      entry.bytes -= evicted.bytes;
      entry.evictedThroughSeq = evicted.seq;
      entry.head++;
    }
    // Compact once the evicted prefix dominates the array so the backing store
    // can't grow without bound on a long-lived session (amortized O(1): the
    // slice runs at most once per ~live-chunk-count appends).
    if (entry.head > 0 && entry.head * 2 >= entry.chunks.length) {
      entry.chunks = entry.chunks.slice(entry.head);
      entry.head = 0;
    }
    return seq;
  }

  /** Point-in-time snapshot: all stored output plus the newest sequence. */
  snapshot(sessionId: string): TerminalReplaySnapshot {
    const entry = this.sessions.get(sessionId);
    if (!entry) return { data: "", throughSeq: 0 };
    let data = "";
    const live = entry.head > 0 ? entry.chunks.slice(entry.head) : entry.chunks;
    for (const chunk of live) data += chunk.data;
    const prefix = replayPreamble(entry.boundary);
    if (Buffer.byteLength(prefix, "utf8") + entry.bytes > this.maxBytes) data = "";
    else data = prefix + data;
    return { data, throughSeq: entry.seq };
  }

  /**
   * The output after what `have` claims, when that claim is provably complete: same epoch, not ahead
   * of the store, and nothing after it evicted. Anything else gets the full snapshot.
   */
  update(sessionId: string, have?: TerminalReplayClaim): TerminalReplayUpdate {
    const entry = this.sessions.get(sessionId);
    if (!entry) return this.snapshot(sessionId);
    const epoch = entry.epoch;
    if (
      !have ||
      have.epoch !== epoch ||
      !Number.isSafeInteger(have.seq) ||
      have.seq < entry.evictedThroughSeq ||
      have.seq > entry.seq
    ) {
      return { ...this.snapshot(sessionId), epoch };
    }
    let first = entry.chunks.length;
    while (first > entry.head && entry.chunks[first - 1].seq > have.seq) first--;
    let data = "";
    for (let i = first; i < entry.chunks.length; i++) data += entry.chunks[i].data;
    return { data, throughSeq: entry.seq, epoch, delta: true, fromSeq: have.seq };
  }

  isBracketedPasteEnabled(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.current.modes.bracketedPaste === true;
  }

  isFocusReportingEnabled(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.current.modes.sendFocus === true;
  }

  lastQuerySeq(sessionId: string): number {
    return this.sessions.get(sessionId)?.lastQuerySeq ?? 0;
  }

  /**
   * Clear stored output but KEEP the sequence counter. Used on an intentional
   * restart: the next process generation continues the counter, so a client
   * still holding an old `throughSeq` cannot mistake fresh output for a
   * duplicate.
   */
  clear(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (entry) {
      entry.chunks = [];
      entry.head = 0;
      entry.bytes = 0;
      entry.epoch = randomUUID();
      entry.evictedThroughSeq = entry.seq;
      entry.lastQuerySeq = 0;
      entry.boundary = defaultBoundaryState();
      entry.current = defaultBoundaryState();
    }
  }

  /** Drop everything including the counter. Used on session/panel destroy. */
  delete(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** Drop every session belonging to a workspace (workspace/profile delete). */
  deleteWorkspace(workspaceId: string): void {
    const prefix = `${workspaceId}:`;
    for (const sessionId of this.sessions.keys()) {
      if (sessionId.startsWith(prefix)) this.sessions.delete(sessionId);
    }
  }
}
