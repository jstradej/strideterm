/**
 * Last-resort memory-safety decision for a filtered socket, exported for unit
 * tests (kernel socket buffers on loopback absorb multi-MB queues, so the
 * accounting can't be exercised deterministically over real TCP).
 *
 * The decision is made on the EXISTING live backlog only — never on the size of
 * the frame about to be sent. A large one-shot frame on an empty/draining
 * socket must pass (that was the 2.4.11 regression). `trip` means the
 * already-queued live backlog alone exceeds `limit`, i.e. the socket has wedged
 * hard; normal slow-consumer detection is the time-based socketStallDecision,
 * this is only the absolute ceiling.
 *
 * `exemptBytes` is the count of replay bytes STILL queued on the socket. It is
 * maintained precisely by the caller: incremented when a replay is enqueued and
 * decremented by that replay's send-drain callback when it actually flushes — so
 * it can never credit already-drained replay (or any live/state byte) as exempt.
 * The live backlog is `bufferedAmount - exemptBytes` (clamped at 0 to absorb
 * transient skew between the drain callback and the OS socket buffer).
 */
export function terminalBackpressureDecision(
  exemptBytes: number,
  bufferedAmount: number,
  limit: number,
): { trip: boolean } {
  const liveBacklog = Math.max(0, bufferedAmount - exemptBytes);
  return { trip: liveBacklog > limit };
}

/**
 * Time-based stall decision for a filtered socket, exported for unit tests.
 * Replaces "one big frame closes the socket" with "a backlog that never drains
 * closes the socket". A socket below the watermark is healthy and clears its
 * stall clock; a backlogged socket that keeps shrinking is making progress and
 * also resets the clock; only a backlog that sits above the watermark WITHOUT
 * progress for `graceMs` trips.
 */
export function socketStallDecision(args: {
  liveBacklog: number;
  prevLiveBacklog: number;
  backlogSince: number | null;
  now: number;
  thresholdBytes: number;
  graceMs: number;
}): { backlogSince: number | null; trip: boolean } {
  const { liveBacklog, prevLiveBacklog, backlogSince, now, thresholdBytes, graceMs } = args;
  if (liveBacklog <= thresholdBytes) return { backlogSince: null, trip: false };
  // Backlogged: start the clock on first entry, and restart it whenever the
  // backlog shrinks (the consumer IS draining, just slowly).
  if (backlogSince === null || liveBacklog < prevLiveBacklog) return { backlogSince: now, trip: false };
  return { backlogSince, trip: now - backlogSince >= graceMs };
}

/**
 * Total time-to-drain accounting for the stall sweep, exported for unit tests.
 * DISTINCT from the stall-grace clock (socketStallDecision.backlogSince, which
 * must reset on every shrink so a slowly-but-steadily draining socket is never
 * closed): `backlogEnteredAt` is stamped ONCE on the first crossing above the
 * watermark and NOT reset when the backlog merely shrinks, so a backlog that
 * drains in steps reports the full first-crossing→cleared span rather than only
 * its final step. Returns the next `backlogEnteredAt` and, on the tick the
 * backlog clears, the total drain duration to record (else null).
 */
export function drainTelemetryTransition(args: {
  backlogEnteredAt: number | null;
  backloggedNow: boolean;
  now: number;
}): { backlogEnteredAt: number | null; drainMs: number | null } {
  const { backlogEnteredAt, backloggedNow, now } = args;
  if (backlogEnteredAt === null && backloggedNow) return { backlogEnteredAt: now, drainMs: null };
  if (backlogEnteredAt !== null && !backloggedNow) return { backlogEnteredAt: null, drainMs: now - backlogEnteredAt };
  return { backlogEnteredAt, drainMs: null };
}

/**
 * Latest-wins state-send coalescer for one socket. At most one state frame is
 * in flight; a state produced while a send is in flight replaces the single
 * pending frame, so a burst of mutations delivers only the newest follow-up
 * rather than N queued historical snapshots. `send` must invoke its callback
 * once the frame has drained to the OS. Terminal / docker / ssh streams do NOT
 * use this — they keep strict ordering via checkedSend.
 *
 * `enqueue` returns what happened so the caller can drive telemetry:
 *   "dispatched" — sent immediately (nothing was in flight);
 *   "queued"     — held as the single pending frame (a send is in flight);
 *   "coalesced"  — replaced a previously-pending frame that was never sent.
 */
export function makeStateCoalescer(send: (data: string, onDrain: () => void) => void): {
  enqueue: (data: string) => "dispatched" | "queued" | "coalesced";
  hasPending: () => boolean;
} {
  let sending = false;
  let pending: string | null = null;
  function dispatch(data: string): void {
    sending = true;
    send(data, onDrain);
  }
  function onDrain(): void {
    sending = false;
    if (pending !== null) {
      const next = pending;
      pending = null;
      dispatch(next);
    }
  }
  function enqueue(data: string): "dispatched" | "queued" | "coalesced" {
    if (sending) {
      const replaced = pending !== null;
      pending = data;
      return replaced ? "coalesced" : "queued";
    }
    dispatch(data);
    return "dispatched";
  }
  return { enqueue, hasPending: () => pending !== null };
}

/**
 * Diagnostic aggregator for remote state delivery. Everything here is
 * telemetry — never a hard pass/fail limit. Tracks serialized frame sizes
 * (p50/p95), state broadcasts produced vs actually sent vs coalesced away, the
 * high-water live backlog and backlog drain times. Exported for unit tests.
 */
export function createRemoteTelemetry(now: () => number = () => Date.now()) {
  const startedAt = now();
  let stateProduced = 0;
  let stateSent = 0;
  let stateCoalesced = 0;
  let maxBacklog = 0;
  const frameSizes: number[] = [];
  const drainMs: number[] = [];
  const MAX_SAMPLES = 512;
  function sample(arr: number[], v: number): void {
    arr.push(v);
    if (arr.length > MAX_SAMPLES) arr.shift();
  }
  function pct(arr: number[], p: number): number {
    if (arr.length === 0) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
    return sorted[idx];
  }
  // Frames actually delivered (post-coalescing) per minute since start — the
  // rate the plan asks for. Cumulative so it never mutates on read; the periodic
  // logger emits it every minute, exposing the delivery-frequency trend that the
  // raw cumulative counts alone hide (a burst vs a steady trickle look the same
  // in `stateSent`, but not in the rate between two log lines).
  function sendRatePerMin(): number {
    const elapsedMs = Math.max(1, now() - startedAt);
    return Number(((stateSent * 60000) / elapsedMs).toFixed(2));
  }
  return {
    recordStateProduced: (): void => {
      stateProduced++;
    },
    recordStateSent: (): void => {
      stateSent++;
    },
    recordStateCoalesced: (): void => {
      stateCoalesced++;
    },
    recordFrame: (bytes: number): void => sample(frameSizes, bytes),
    recordBacklog: (bytes: number): void => {
      if (bytes > maxBacklog) maxBacklog = bytes;
    },
    recordDrainMs: (ms: number): void => sample(drainMs, ms),
    hasActivity: (): boolean => stateProduced > 0 || frameSizes.length > 0,
    snapshot: () => ({
      stateProduced,
      stateSent,
      stateCoalesced,
      sendRatePerMin: sendRatePerMin(),
      frameP50: pct(frameSizes, 50),
      frameP95: pct(frameSizes, 95),
      maxBacklog,
      drainP95Ms: pct(drainMs, 95),
      frameSamples: frameSizes.length,
    }),
  };
}
