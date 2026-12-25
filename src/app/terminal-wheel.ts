import type { Terminal } from "@xterm/xterm";

export function tracksWheel(term: Terminal): boolean {
  const mode = term.modes?.mouseTrackingMode;
  return mode === "vt200" || mode === "drag" || mode === "any";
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
