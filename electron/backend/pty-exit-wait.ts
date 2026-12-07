export interface ExitObservable {
  onExit(listener: () => void): unknown;
}

// node-pty terminates a ConPTY session's conout worker thread on a 1 s timer (FLUSH_DATA_INTERVAL) started by
// kill(), while its "exit" can fire earlier, when the output socket closes. A process that quits before the
// timer ran tears Node down with the worker still alive and can hang joining it.
export const CONPTY_WORKER_TEARDOWN_MS = 1200;
export const CONPTY_TEARDOWN_CAP_MS = 2000;

/** Resolves once every handle exited and at least `minMs` passed since the call, or at `capMs`. */
export function waitForPtyExits(
  handles: readonly ExitObservable[],
  capMs: number = CONPTY_TEARDOWN_CAP_MS,
  minMs: number = CONPTY_WORKER_TEARDOWN_MS,
): Promise<void> {
  if (handles.length === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let pending = handles.length;
    let minElapsed = false;
    const done = () => {
      clearTimeout(capTimer);
      clearTimeout(minTimer);
      resolve();
    };
    const capTimer = setTimeout(done, capMs);
    const minTimer = setTimeout(() => {
      minElapsed = true;
      if (pending === 0) done();
    }, minMs);
    for (const handle of handles) {
      let counted = false;
      const onExited = () => {
        if (counted) return;
        counted = true;
        if (--pending === 0 && minElapsed) done();
      };
      try {
        handle.onExit(onExited);
      } catch {
        onExited();
      }
    }
  });
}
