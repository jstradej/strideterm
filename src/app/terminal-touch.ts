import type { Terminal } from "@xterm/xterm";
import { sendWheelTicks } from "./terminal-wheel.js";
import type { TerminalControllerApi } from "./terminal-controller.js";

export interface TerminalTouchCtx {
  mount: HTMLDivElement;
  term: Terminal;
  sessionId: string;
  touchClient: boolean;
  api: TerminalControllerApi;
  shared: { capturedReports: string[] | null };
  getOverlay: () => unknown;
  applyFontSize: (size: number) => void;
  onOverscrollRefresh?: () => void;
  onTextSelectionRequested?: (sessionId: string) => void;
}

export function attachTerminalTouch(ctx: TerminalTouchCtx) {
  const { mount, term, sessionId, touchClient, api, shared } = ctx;
  const { getOverlay, applyFontSize, onOverscrollRefresh, onTextSelectionRequested } = ctx;

  // Touch scroll (1 finger) + pinch zoom (2 fingers).
  // touchstart calls preventDefault() to take ownership of all touch
  // behaviour. Desktop touchscreens retain xterm's tap-to-focus behaviour;
  // remote/mobile clients use MobileInputBar and must not focus xterm's
  // hidden textarea (which would raise the software keyboard unexpectedly).
  const touch = {
    mode: "none" as "none" | "scroll" | "pinch" | "keyboard-pan",
    startPan: 0,
    lastY: 0,
    startY: 0,
    startX: 0,
    scrollAccum: 0,
    startDist: 0,
    startFont: 0,
    // Pull-up-to-refresh: when the user keeps swiping toward newer
    // content but viewportY can't go any further (already at bottom of
    // buffer), we accumulate the wasted pixels here. If the total
    // crosses OVERSCROLL_REFRESH_PX before touchend, we treat the
    // gesture as "refresh now" and call onOverscrollRefresh.
    overscrollAccum: 0,
    // --- Long press → "Select text" panel ---------------------------------
    // Deliberately part of THIS arbitration rather than a second recognizer
    // bolted on top: a competing recognizer would race the scroll handler
    // above and fire mid-swipe.
    longPressTimer: null as number | null,
    /** PEAK movement since touchstart, per axis. The final distance is not
     *  enough — a finger that wanders 40 px away and comes back is a drag,
     *  not a press. */
    maxMoveX: 0,
    maxMoveY: 0,
    /** A long press already opened the panel for this gesture: no scroll, no
     *  tap-to-focus, no overscroll refresh until every finger lifts. */
    consumed: false,
    /** A second finger joined. No long press until a NEW gesture starts. */
    blocked: false,
  };
  // Distance threshold for the refresh gesture. ~100 px is large enough
  // that an accidental tail of a normal scroll won't trigger it but small
  // enough to be a comfortable single swipe on a phone.
  const OVERSCROLL_REFRESH_PX = 100;
  /** How long one still finger has to rest before the panel opens. */
  const LONG_PRESS_MS = 500;
  /** Movement budget, in CSS px, before the press counts as a drag. */
  const LONG_PRESS_MOVE_PX = 10;
  /**
   * Window after a consumed long press in which the synthetic `click` /
   * `contextmenu` the browser may still emit for that same gesture is
   * swallowed. Without it the finger that opened the panel lands on
   * whatever button the panel just drew under it.
   */
  const LONG_PRESS_SYNTHETIC_MS = 700;

  function keyboardOverlap(): number {
    if (!document.documentElement.classList.contains("native-keyboard-viewport")) return 0;
    if (mount.closest(".workspace-main")?.querySelector(".mobile-input-bar--landscape.mobile-input-bar--system")) {
      return 0;
    }
    const bottom =
      Number.parseFloat(document.documentElement.style.getPropertyValue("--strideterm-keyboard-bottom")) || 0;
    return Math.min(bottom, Math.max(0, mount.clientHeight - 32));
  }

  function requestNativeViewportMetrics(): void {
    try {
      window.StridetermViewport?.postMessage?.("refresh");
    } catch {
      // A detached WebView bridge must not cancel the touch gesture.
    }
  }

  function keyboardPan(): number {
    const pan = Number.parseFloat(document.documentElement.style.getPropertyValue("--strideterm-keyboard-pan")) || 0;
    return Math.min(pan, keyboardOverlap());
  }

  let syntheticSuppressTimer: number | null = null;
  let suppressSynthetic = false;

  function swallowSyntheticFromLongPress(event: Event): void {
    if (!suppressSynthetic) return;
    // `contextmenu` is scoped to the terminal itself. Everywhere else it is
    // the system selection callout — which is the entire point of the panel
    // the press just opened, and the panel can be under the finger within
    // this window. Only `click` is swallowed globally, because that is the
    // one that presses a button the panel has just drawn there.
    if (event.type === "contextmenu" && !mount.contains(event.target as Node | null)) return;
    clearSyntheticSuppression();
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }

  function clearSyntheticSuppression(): void {
    if (suppressSynthetic) {
      window.removeEventListener("click", swallowSyntheticFromLongPress, { capture: true });
      window.removeEventListener("contextmenu", swallowSyntheticFromLongPress, { capture: true });
    }
    suppressSynthetic = false;
    if (syntheticSuppressTimer !== null) {
      window.clearTimeout(syntheticSuppressTimer);
      syntheticSuppressTimer = null;
    }
  }

  /** Read-only probe for handlers that want to bail out of a synthetic
   *  event without consuming the suppression window (the click may still
   *  be on its way). */
  function isLongPressConsumingSyntheticEvents(): boolean {
    return suppressSynthetic;
  }

  /**
   * Listen on `window` in the capture phase, and only for as long as the
   * window lasts: the panel is teleported to <body>, so the stray click
   * lands on the dialog rather than inside this mount, and a listener that
   * outlived the gesture would be one more global handler per pane.
   */
  function armSyntheticSuppression(): void {
    if (!suppressSynthetic) {
      window.addEventListener("click", swallowSyntheticFromLongPress, { capture: true });
      window.addEventListener("contextmenu", swallowSyntheticFromLongPress, { capture: true });
    }
    suppressSynthetic = true;
    if (syntheticSuppressTimer !== null) window.clearTimeout(syntheticSuppressTimer);
    syntheticSuppressTimer = window.setTimeout(clearSyntheticSuppression, LONG_PRESS_SYNTHETIC_MS);
  }

  function cancelLongPress(): void {
    if (touch.longPressTimer === null) return;
    window.clearTimeout(touch.longPressTimer);
    touch.longPressTimer = null;
  }

  function armLongPress(): void {
    cancelLongPress();
    if (!onTextSelectionRequested) return;
    touch.longPressTimer = window.setTimeout(() => {
      touch.longPressTimer = null;
      if (touch.blocked || touch.consumed) return;
      // A dialog is already up — including, after a first long press, this
      // one. Opening a second panel over it (or replacing whichever dialog
      // the user is in the middle of) is never what the gesture meant.
      if (getOverlay()) return;
      touch.consumed = true;
      // The gesture belongs to the panel now: stop scrolling with it and
      // drop any overscroll travel so lifting the finger can't also fire
      // the pull-to-refresh.
      touch.mode = "none";
      touch.overscrollAccum = 0;
      armSyntheticSuppression();
      onTextSelectionRequested(sessionId);
    }, LONG_PRESS_MS);
  }

  function releaseTouchGesture(): void {
    cancelLongPress();
    clearSyntheticSuppression();
    touch.mode = "none";
    touch.consumed = false;
    touch.blocked = false;
    touch.overscrollAccum = 0;
  }

  function getTouchDist(e: TouchEvent): number {
    const t0 = e.touches[0];
    const t1 = e.touches[1];
    return Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
  }

  // xterm focuses its hidden textarea on every mousedown, which on a phone
  // raises the keyboard over a terminal the user only tapped. A disabled
  // textarea cannot take the focus.
  function withoutTextareaFocus(run: () => void): void {
    const textarea = term.textarea;
    if (!touchClient || !textarea || document.activeElement === textarea) {
      run();
      return;
    }
    const wasDisabled = textarea.disabled;
    textarea.disabled = true;
    try {
      run();
    } finally {
      textarea.disabled = wasDisabled;
    }
  }

  // touchstart's preventDefault() also stops the browser from turning a tap
  // into mouse events, so nothing a desktop mouse clicks — a link, or a
  // full-screen TUI's own control such as Claude Code's "1 new message" —
  // answered a finger. Without mouse tracking a click is xterm's own
  // business (links), so only a tap that lands on a link clicks: a stray tap
  // neither starts a selection nor reaches the app. An app that tracks the
  // mouse gets the pointer's arrival and the click, encoded by xterm in the
  // protocol the app asked for, as ONE write — the backend delivers them the
  // way a person's pointer would, which a gap between two messages sent from
  // here could not guarantee across the network (see clickSession).
  function clickAtTap(clientX: number, clientY: number): void {
    const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
    if (!screen) return;
    const init: MouseEventInit = { clientX, clientY, button: 0, bubbles: true, cancelable: true };
    const press = () =>
      withoutTextareaFocus(() => {
        screen.dispatchEvent(new MouseEvent("mousedown", { ...init, buttons: 1 }));
        screen.dispatchEvent(new MouseEvent("mouseup", init));
      });
    const mouseMode = term.modes?.mouseTrackingMode;
    if (!mouseMode || mouseMode === "none") {
      screen.dispatchEvent(new MouseEvent("mousemove", init));
      if (screen.classList.contains("xterm-cursor-pointer")) press();
      return;
    }
    const arrival = captureReports(() => screen.dispatchEvent(new MouseEvent("mousemove", init)));
    const click = captureReports(press);
    if (!click) return;
    if (api.clickTerminal) api.clickTerminal(sessionId, click, arrival);
    else api.writeTerminal(sessionId, arrival + click);
  }

  /** What xterm reports to the app while `run` runs — kept back instead of sent. */
  function captureReports(run: () => void): string {
    const reports: string[] = [];
    shared.capturedReports = reports;
    try {
      run();
    } finally {
      shared.capturedReports = null;
    }
    return reports.join("");
  }

  mount.addEventListener(
    "touchstart",
    (e) => {
      e.preventDefault();
      if (e.touches.length === 1) {
        // A fresh gesture (finger count went 0 → 1) — this is the only
        // place a long press can be re-armed after a second finger.
        touch.consumed = false;
        touch.blocked = false;
        touch.maxMoveX = 0;
        touch.maxMoveY = 0;
        requestNativeViewportMetrics();
        touch.mode = keyboardOverlap() > 0 ? "keyboard-pan" : "scroll";
        touch.startPan = keyboardPan();
        touch.lastY = e.touches[0].clientY;
        touch.startY = e.touches[0].clientY;
        touch.startX = e.touches[0].clientX;
        touch.scrollAccum = 0;
        touch.overscrollAccum = 0;
        armLongPress();
      } else if (e.touches.length === 2) {
        touch.blocked = true;
        cancelLongPress();
        const dist = getTouchDist(e);
        if (dist < 40) {
          touch.mode = "scroll";
          touch.lastY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
          touch.startY = touch.lastY;
          touch.startX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
          touch.scrollAccum = 0;
          touch.overscrollAccum = 0;
        } else {
          touch.mode = "pinch";
          touch.startDist = dist;
          touch.startFont = (term.options.fontSize ?? 13) as number;
        }
      } else {
        touch.blocked = true;
        cancelLongPress();
        touch.mode = "none";
      }
    },
    { passive: false },
  );

  mount.addEventListener(
    "touchmove",
    (e) => {
      e.preventDefault();
      if (touch.longPressTimer !== null && e.touches.length >= 1) {
        touch.maxMoveX = Math.max(touch.maxMoveX, Math.abs(e.touches[0].clientX - touch.startX));
        touch.maxMoveY = Math.max(touch.maxMoveY, Math.abs(e.touches[0].clientY - touch.startY));
        if (touch.maxMoveX > LONG_PRESS_MOVE_PX || touch.maxMoveY > LONG_PRESS_MOVE_PX) cancelLongPress();
      }
      if (touch.consumed) return;
      if (e.touches.length === 1) {
        const currentY = e.touches[0].clientY;
        const overlap = keyboardOverlap();
        if (touch.mode === "keyboard-pan" && overlap <= 0) {
          // IME geometry can change during a drag. Rebase at the transition
          // so the remaining finger travel scrolls normally without replaying
          // the pan distance as a sudden scroll jump.
          cancelLongPress();
          touch.mode = "scroll";
          touch.lastY = currentY;
          touch.startY = currentY;
          touch.scrollAccum = 0;
          touch.overscrollAccum = 0;
          document.documentElement.style.setProperty("--strideterm-keyboard-pan", "0px");
        } else if (touch.mode === "scroll" && overlap > 0) {
          // Fresh native metrics can report an IME opening during a scroll
          // gesture. Rebase there too, so pre-keyboard movement never becomes
          // terminal input or an artificial pan jump.
          cancelLongPress();
          touch.mode = "keyboard-pan";
          touch.startPan = keyboardPan();
          touch.lastY = currentY;
          touch.startY = currentY;
          touch.scrollAccum = 0;
          touch.overscrollAccum = 0;
        }
      }
      if (touch.mode === "keyboard-pan" && e.touches.length >= 1) {
        const currentY = e.touches[0].clientY;
        const overlap = keyboardOverlap();
        const pan = touch.startPan - (currentY - touch.startY);
        document.documentElement.style.setProperty(
          "--strideterm-keyboard-pan",
          `${Math.max(0, Math.min(overlap, pan))}px`,
        );
      } else if (touch.mode === "scroll" && e.touches.length >= 1) {
        const currentY = e.touches[0].clientY;
        const dy = touch.lastY - currentY;
        touch.lastY = currentY;
        touch.scrollAccum += dy;
        const fontSize = (term.options.fontSize ?? 13) as number;
        const lineHeight = Math.max(8, fontSize * ((term.options.lineHeight as number) || 1));
        const lines = Math.floor(Math.abs(touch.scrollAccum) / lineHeight);
        if (lines > 0) {
          const dir = touch.scrollAccum > 0 ? 1 : -1;
          touch.scrollAccum -= dir * lines * lineHeight;
          if (term.buffer.active.type === "alternate") {
            // A full-screen TUI that tracks the mouse (Claude Code, Codex)
            // scrolls its own transcript on the wheel; the alternate buffer
            // has no scrollback for xterm to move through, and arrow keys
            // only walk the TUI's prompt history. Hand it what a desktop
            // mouse wheel sends: a wheel through xterm's own listener, which
            // encodes it in the protocol the app asked for, at the finger.
            const mouseMode = term.modes?.mouseTrackingMode;
            const wheelTarget = mouseMode && mouseMode !== "none" ? term.element : undefined;
            if (wheelTarget) {
              sendWheelTicks(wheelTarget, dir * lines, e.touches[0].clientX, currentY);
            } else {
              const seq = dir > 0 ? "\x1b[B" : "\x1b[A";
              for (let i = 0; i < lines; i++) api.writeTerminal(sessionId, seq);
            }
          } else {
            const oldViewportY = term.buffer.active.viewportY;
            term.scrollLines(dir * lines);
            const newViewportY = term.buffer.active.viewportY;
            // Pull-up-to-refresh detection. When the user keeps swiping
            // toward newer content (dir > 0 = swipe up in our inverted
            // touch model) but xterm refused to advance — i.e. we're
            // already pegged at buffer.baseY — count the unspent travel.
            // Reset on any successful scroll or any swipe in the opposite
            // direction, so a normal scroll back-and-forth never triggers
            // refresh by accident.
            if (dir > 0 && oldViewportY === newViewportY && newViewportY === term.buffer.active.baseY) {
              touch.overscrollAccum += lines * lineHeight;
            } else {
              touch.overscrollAccum = 0;
            }
          }
        }
      } else if (touch.mode === "pinch" && e.touches.length >= 2) {
        const dist = getTouchDist(e);
        if (dist < 40 || touch.startDist < 40) return;
        applyFontSize(Math.round(touch.startFont * (dist / touch.startDist)));
      }
    },
    { passive: false },
  );

  mount.addEventListener(
    "touchend",
    (e) => {
      cancelLongPress();
      // The panel already owns this gesture: the lift must not focus the
      // terminal, must not refresh, and must not reach whatever button the
      // panel drew under the finger. `consumed` stays set until the next
      // touchstart so a second finger lifting can't undo any of that.
      if (touch.consumed) {
        touch.mode = "none";
        touch.overscrollAccum = 0;
        armSyntheticSuppression();
        return;
      }
      // Pull-up-to-refresh: if the user travelled past the bottom of the
      // scroll buffer by more than the threshold during this gesture,
      // fire the refresh callback instead of (and before) any other
      // touchend interpretation.
      if (
        touch.overscrollAccum >= OVERSCROLL_REFRESH_PX &&
        term.buffer.active.type === "normal" &&
        term.buffer.active.viewportY === term.buffer.active.baseY &&
        onOverscrollRefresh
      ) {
        touch.overscrollAccum = 0;
        touch.mode = "none";
        term.refresh(0, term.rows - 1);
        onOverscrollRefresh();
        return;
      }
      if ((touch.mode === "scroll" || touch.mode === "keyboard-pan") && e.changedTouches.length === 1) {
        const lift = e.changedTouches[0];
        const dx = Math.abs(lift.clientX - touch.startX);
        const dy = Math.abs(lift.clientY - touch.startY);
        if (dx < 10 && dy < 10 && touch.maxMoveX < 10 && touch.maxMoveY < 10) {
          // Give the pane the same opportunity as desktop mousedown before a tap
          // becomes a link activation or a mouse report to the running program.
          const tap = new MouseEvent("terminaltap", {
            clientX: lift.clientX,
            clientY: lift.clientY,
            bubbles: true,
            cancelable: true,
          });
          if (!mount.dispatchEvent(tap)) {
            touch.mode = "none";
            return;
          }
          // Desktop touchscreen tap: focus the terminal for direct typing —
          // first, so the click lands in an already focused terminal.
          if (!touchClient && touch.mode === "scroll") term.focus();
          clickAtTap(lift.clientX, lift.clientY);
        }
      }
      touch.mode = "none";
    },
    { passive: true },
  );
  mount.addEventListener(
    "touchcancel",
    () => {
      cancelLongPress();
      touch.mode = "none";
    },
    { passive: true },
  );

  return { releaseTouchGesture, isLongPressConsumingSyntheticEvents };
}
