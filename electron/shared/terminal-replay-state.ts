// State at the left edge of a bounded terminal stream. Both the backend replay
// and the renderer queue for unopened panes can discard the initial mode setup.
// Keep the parser between chunks, including a cut in the middle of a sequence.
type ParserState = "ground" | "escape" | "csi" | "osc" | "string";
type MouseTrackingMode = "none" | "x10" | "vt200" | "drag" | "any";
type MouseEncoding = "default" | "sgr" | "sgr-pixels";

interface TerminalModeState {
  applicationCursorKeys: boolean;
  applicationKeypad: boolean;
  alternateBuffer: boolean;
  mouseTracking: MouseTrackingMode;
  mouseEncoding: MouseEncoding;
  sendFocus: boolean;
  bracketedPaste: boolean;
  synchronizedOutput: boolean;
}

export interface ReplayBoundaryState {
  parser: ParserState;
  csi: string;
  csiOverflow: boolean;
  escape: string;
  escapeOverflow: boolean;
  modes: TerminalModeState;
}

const MAX_CSI_LENGTH = 128;

function defaultModeState(): TerminalModeState {
  return {
    applicationCursorKeys: false,
    applicationKeypad: false,
    alternateBuffer: false,
    mouseTracking: "none",
    mouseEncoding: "default",
    sendFocus: false,
    bracketedPaste: false,
    synchronizedOutput: false,
  };
}

export function defaultBoundaryState(): ReplayBoundaryState {
  return {
    parser: "ground",
    csi: "",
    csiOverflow: false,
    escape: "",
    escapeOverflow: false,
    modes: defaultModeState(),
  };
}

function resetModesAfterSoftReset(modes: TerminalModeState): void {
  modes.applicationCursorKeys = false;
  modes.applicationKeypad = false;
  modes.sendFocus = false;
  modes.bracketedPaste = false;
  modes.synchronizedOutput = false;
}

function resetModesAfterRis(state: ReplayBoundaryState): void {
  state.modes = defaultModeState();
}

function applyPrivateModes(state: ReplayBoundaryState, params: string, enabled: boolean): void {
  for (const token of params.split(";")) {
    if (!/^\d+$/.test(token)) continue;
    const mode = Number(token);
    switch (mode) {
      case 1:
        state.modes.applicationCursorKeys = enabled;
        break;
      case 9:
        state.modes.mouseTracking = enabled ? "x10" : "none";
        break;
      case 47:
      case 1047:
      case 1049:
        state.modes.alternateBuffer = enabled;
        break;
      case 66:
        state.modes.applicationKeypad = enabled;
        break;
      case 1000:
        state.modes.mouseTracking = enabled ? "vt200" : "none";
        break;
      case 1002:
        state.modes.mouseTracking = enabled ? "drag" : "none";
        break;
      case 1003:
        state.modes.mouseTracking = enabled ? "any" : "none";
        break;
      case 1004:
        state.modes.sendFocus = enabled;
        break;
      case 1006:
        state.modes.mouseEncoding = enabled ? "sgr" : "default";
        break;
      case 1016:
        state.modes.mouseEncoding = enabled ? "sgr-pixels" : "default";
        break;
      case 2004:
        state.modes.bracketedPaste = enabled;
        break;
      case 2026:
        state.modes.synchronizedOutput = enabled;
        break;
    }
  }
}

function applyCsi(state: ReplayBoundaryState, sequence: string): void {
  const final = sequence.at(-1) || "";
  const body = sequence.slice(0, -1);
  if (body === "!" && final === "p") {
    resetModesAfterSoftReset(state.modes);
    return;
  }
  if (
    [...body].some((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code <= 0x2f;
    })
  )
    return;
  if (body.startsWith("?") && (final === "h" || final === "l")) {
    applyPrivateModes(state, body.slice(1), final === "h");
  }
}

// The return value lets the backend infer a frame for older clients that omit replyToSeq. Track
// the completion of a possible query, even if its introducer was in another
// chunk. Formatting and cursor movement must not replace an earlier query.
export function feedControlState(state: ReplayBoundaryState, data: string): boolean {
  let mayQuery = false;
  for (let i = 0; i < data.length; i++) {
    const code = data.charCodeAt(i);
    const ch = data[i];

    // xterm's parser applies these transitions from every parser state.
    if (code === 0x18 || code === 0x1a) {
      state.parser = "ground";
      state.csi = "";
      state.csiOverflow = false;
      state.escape = "";
      state.escapeOverflow = false;
      continue;
    }
    if (code === 0x1b) {
      // ESC ends OSC/DCS/APC in xterm before the rest of ST is parsed.
      if (state.parser === "osc" || state.parser === "string") mayQuery = true;
      state.parser = "escape";
      state.csi = "";
      state.csiOverflow = false;
      state.escape = "\u001b";
      state.escapeOverflow = false;
      continue;
    }
    if (code >= 0x80 && code <= 0x9f) {
      if (code === 0x9c) mayQuery = true;
      state.csi = "";
      state.csiOverflow = false;
      state.escape = "";
      state.escapeOverflow = false;
      if (code === 0x9b) state.parser = "csi";
      else if (code === 0x9d) state.parser = "osc";
      else if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) state.parser = "string";
      else state.parser = "ground";
      continue;
    }

    if (state.parser === "ground") {
      continue;
    }

    if (state.parser === "escape") {
      if (code < 0x20 || code === 0x7f) {
        continue;
      } else if (!state.escapeOverflow && state.escape === "\u001b" && ch === "[") {
        state.parser = "csi";
        state.csi = "";
        state.csiOverflow = false;
        state.escape = "";
      } else if (!state.escapeOverflow && state.escape === "\u001b" && ch === "]") {
        state.parser = "osc";
        state.escape = "";
      } else if (
        !state.escapeOverflow &&
        state.escape === "\u001b" &&
        (ch === "P" || ch === "X" || ch === "^" || ch === "_")
      ) {
        state.parser = "string";
        state.escape = "";
      } else if (code >= 0x20 && code <= 0x2f) {
        if (!state.escapeOverflow) {
          if (state.escape.length < MAX_CSI_LENGTH) state.escape += ch;
          else {
            state.escape = "";
            state.escapeOverflow = true;
          }
        }
      } else if (code >= 0x30 && code <= 0x7e) {
        if (ch === "\\" || ch === "Z") mayQuery = true; // ST or DECID
        if (!state.escapeOverflow) {
          const sequence = state.escape + ch;
          if (sequence === "\u001bc") resetModesAfterRis(state);
          else if (sequence === "\u001b=") state.modes.applicationKeypad = true;
          else if (sequence === "\u001b>") state.modes.applicationKeypad = false;
        }
        state.parser = "ground";
        state.escape = "";
        state.escapeOverflow = false;
      } else {
        state.parser = "ground";
        state.escape = "";
        state.escapeOverflow = false;
      }
      continue;
    }

    if (state.parser === "csi") {
      if (code >= 0x40 && code <= 0x7e) {
        // DA, DSR, DECRQM, XTVERSION, window reports, Kitty keyboard
        // and XTSMGRAPHICS. Match final bytes even for private variants.
        if ("cnpqtuS".includes(ch)) mayQuery = true;
        if (!state.csiOverflow) applyCsi(state, state.csi + ch);
        state.parser = "ground";
        state.csi = "";
        state.csiOverflow = false;
      } else if (code >= 0x20 && code <= 0x3f) {
        if (!state.csiOverflow) {
          if (state.csi.length < MAX_CSI_LENGTH) state.csi += ch;
          else {
            state.csi = "";
            state.csiOverflow = true;
          }
        }
      } else if (code < 0x20) {
        continue;
      } else if (code === 0x7f) {
        continue;
      } else {
        state.parser = "ground";
        state.csi = "";
        state.csiOverflow = false;
      }
      continue;
    }

    if (state.parser === "osc" || state.parser === "string") {
      if (state.parser === "osc" && code === 0x07) {
        mayQuery = true;
        state.parser = "ground";
      }
      continue;
    }
  }
  return mayQuery;
}

function modePreamble(modes: TerminalModeState): string {
  let data = "";
  if (modes.alternateBuffer) data += "\u001b[?1049h";
  if (modes.applicationCursorKeys) data += "\u001b[?1h";
  if (modes.applicationKeypad) data += "\u001b=";
  if (modes.mouseTracking !== "none") {
    const parameter = { x10: 9, vt200: 1000, drag: 1002, any: 1003 }[modes.mouseTracking];
    data += `\u001b[?${parameter}h`;
  }
  if (modes.mouseEncoding === "sgr") data += "\u001b[?1006h";
  else if (modes.mouseEncoding === "sgr-pixels") data += "\u001b[?1016h";
  if (modes.sendFocus) data += "\u001b[?1004h";
  if (modes.bracketedPaste) data += "\u001b[?2004h";
  if (modes.synchronizedOutput) data += "\u001b[?2026h";
  return data;
}

function parserContinuation(state: ReplayBoundaryState): string {
  switch (state.parser) {
    case "ground":
      return "";
    case "escape":
      return state.escapeOverflow ? "\u001b!" : state.escape;
    case "csi":
      // An intermediate space makes an overflowed sequence unrecognized while
      // keeping xterm in CSI state until the original suffix reaches its final.
      return state.csiOverflow ? "\u001b[ " : `\u001b[${state.csi}`;
    case "osc":
      // Use an unknown OSC number so the evicted payload cannot be replayed as
      // a title, clipboard, or other recognized OSC command.
      return "\u001b]999999;";
    case "string":
      // APC is inert in xterm and provides the same ST-terminated parser state
      // for an evicted DCS/APC/PM/SOS payload without replaying that payload.
      return "\u001b_";
  }
}

export function replayPreamble(state: ReplayBoundaryState): string {
  return modePreamble(state.modes) + parserContinuation(state);
}
