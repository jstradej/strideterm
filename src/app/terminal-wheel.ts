import type { Terminal } from "@xterm/xterm";

export function appHandlesWheel(term: Terminal): boolean {
  if (term.buffer.active.type !== "alternate") return false;
  const mode = term.modes?.mouseTrackingMode;
  return mode === "vt200" || mode === "drag" || mode === "any";
}

// Bound the amount an app has to process in a single wheel or slider update.
export const MAX_APP_SCROLL_TICKS = 16;
const PIXELS_PER_TICK = 20;

// A typical 100–120 px wheel notch sends 5–6 ticks. Accumulate smaller
// trackpad deltas per control, dropping the remainder on direction changes.
export function createAppWheelTicks() {
  let pixels = 0;
  return (event: WheelEvent): number => {
    const { deltaMode, deltaY } = event;
    if (!deltaY) return 0;
    if (deltaMode !== WheelEvent.DOM_DELTA_PIXEL) {
      pixels = 0;
      const ticks = deltaMode === WheelEvent.DOM_DELTA_LINE ? Math.ceil(Math.abs(deltaY) * 2) : MAX_APP_SCROLL_TICKS;
      return Math.sign(deltaY) * Math.min(MAX_APP_SCROLL_TICKS, ticks);
    }
    if (pixels * deltaY < 0) pixels = 0;
    pixels += deltaY;
    const ticks = Math.trunc(pixels / PIXELS_PER_TICK);
    pixels %= PIXELS_PER_TICK;
    return Math.max(-MAX_APP_SCROLL_TICKS, Math.min(MAX_APP_SCROLL_TICKS, ticks));
  };
}

function center(target: HTMLElement) {
  const rect = target.getBoundingClientRect();
  return { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
}

export function createAppScroll(
  term: Terminal,
  captureReports: (_run: () => void) => string,
  write: (_data: string) => void,
) {
  return (ticks: number, pointer?: WheelEvent) => {
    const target = term.element;
    // The program may have exited between a drag event and the next tick.
    if (!ticks || !target?.isConnected || !appHandlesWheel(term)) return;
    const { clientX, clientY } = pointer ?? center(target);
    // xterm emits just one mouse report regardless of delta magnitude. Let
    // it encode the position and protocol once, then batch the whole move
    // into one PTY write so a fast drag doesn't flood the remote transport.
    const report = captureReports(() => sendWheelTicks(target, Math.sign(ticks), clientX, clientY));
    if (report) write(report.repeat(Math.abs(ticks)));
  };
}

// Let xterm encode each wheel tick in the protocol requested by the program.
export function sendWheelTicks(target: HTMLElement, ticks: number, clientX: number, clientY: number): void {
  for (let i = 0; i < Math.abs(ticks); i++) {
    target.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: Math.sign(ticks),
        deltaMode: WheelEvent.DOM_DELTA_LINE,
        clientX,
        clientY,
        bubbles: true,
        cancelable: true,
      }),
    );
  }
}
