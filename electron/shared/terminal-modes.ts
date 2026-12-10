/**
 * Terminal modes a full-screen program turns on and must turn off again: mouse reporting (X10, normal, highlight,
 * button, any-event, focus, UTF-8, SGR, urxvt, SGR-pixels), the alternate screen, application cursor keys and keypad,
 * bracketed paste, and a hidden cursor. Written to the terminal (never to the process) when a tab's process ends, so
 * a program that was killed or crashed does not leave mouse reports flowing into the next shell as text. A shell that
 * needs one of these modes turns it on again itself.
 */
export const PROGRAM_MODES_OFF =
  "\x1b[?9l\x1b[?1000l\x1b[?1001l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1016l" +
  "\x1b[?1049l\x1b[?1l\x1b>\x1b[?2004l\x1b[?25h";
