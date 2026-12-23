import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { Terminal } from "@xterm/xterm";
import { stubXtermCanvas } from "../../test/helpers/xterm-canvas.js";
import { trackLastCommandOutput } from "./last-command-output.js";

const OSC = "\x1b]133;";

function makeTerm(cols = 20): Terminal {
  const term = new Terminal({ cols, rows: 8, allowProposedApi: true, scrollback: 100 });
  const host = document.createElement("div");
  document.body.append(host);
  term.open(host);
  return term;
}

function write(term: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve));
}

function marker(kind: string, terminator = "\x07"): string {
  return `${OSC}${kind}${terminator}`;
}

describe("trackLastCommandOutput", () => {
  const terms: Terminal[] = [];
  let restoreCanvas: (() => void) | undefined;

  beforeEach(() => {
    restoreCanvas = stubXtermCanvas();
  });

  afterEach(() => {
    for (const term of terms.splice(0)) term.dispose();
    restoreCanvas?.();
    restoreCanvas = undefined;
    document.body.replaceChildren();
  });

  test("captures output between OSC 133 ;C and ;D;code, without a final line ending", async () => {
    const term = makeTerm();
    terms.push(term);
    const output = trackLastCommandOutput(term);

    await write(term, `${marker("A")}prompt$ ${marker("B")}echo hi\r\n`);
    await write(term, marker("C"));
    await write(term, "first\r\nsecond");
    await write(term, marker("D;0"));

    expect(output.read()).toBe("first\nsecond");
  });

  test("skips the Enter echoed after an inline command marker", async () => {
    const term = makeTerm();
    terms.push(term);
    const output = trackLastCommandOutput(term);
    await write(term, "PS> echo ok" + marker("C") + "\r\nok\r\n" + marker("D;0"));
    expect(output.read()).toBe("ok");
  });

  test("handles BEL and ST terminators split across writes", async () => {
    const term = makeTerm();
    terms.push(term);
    const output = trackLastCommandOutput(term);

    await write(term, `${OSC}C`);
    await write(term, "\x07out");
    await write(term, `${OSC}D;0\x1b`);
    await write(term, "\\");

    expect(output.read()).toBe("out");
  });

  test("joins wrapped terminal lines and strips prompt and ANSI sequences", async () => {
    const term = makeTerm(7);
    terms.push(term);
    const output = trackLastCommandOutput(term);

    await write(term, `${marker("A")}user@host:~$ ${marker("B")}printf output\r\n`);
    await write(term, marker("C"));
    await write(term, "\x1b[31mwrapped-output\x1b[0m");
    await write(term, marker("D;0"));

    expect(output.read()).toBe("wrapped-output");
    expect(output.read()).not.toContain("user@host");
    expect(output.read()).not.toContain("\x1b");
  });

  test("does not return an unfinished or stale result", async () => {
    const term = makeTerm();
    terms.push(term);
    const output = trackLastCommandOutput(term);

    await write(term, `${marker("C")}old${marker("D;0")}`);
    expect(output.read()).toBe("old");

    await write(
      term,
      `${marker("C")}${Array.from({ length: 150 }, (_, i) => `line-${i}\r\n`).join("")}${marker("D;0")}`,
    );
    expect(output.read()).toBe("");

    await write(term, `${marker("C")}unfinished`);
    expect(output.read()).toBe("");

    output.reset();
    expect(output.read()).toBe("");
    output.dispose();
    await write(term, `${marker("C")}after-dispose${marker("D;0")}`);
    expect(output.read()).toBe("");
  });

  test("returns empty when no command output boundary has been observed", async () => {
    const term = makeTerm();
    terms.push(term);
    const output = trackLastCommandOutput(term);

    await write(term, `${marker("A")}prompt only\r\nplain terminal text`);

    expect(output.read()).toBe("");
  });
  test("does not copy truncated scrollback or the prompt attached to output without a newline", async () => {
    const term = makeTerm();
    terms.push(term);
    const output = trackLastCommandOutput(term);
    await write(term, marker("C") + "error" + marker("D;1") + marker("A") + "prompt> ");
    expect(output.read()).toBe("error");
    await write(term, marker("C") + "line\r\n".repeat(130) + marker("D;1"));
    expect(output.read()).toBe("");
    await write(term, marker("C") + "test\r\n" + marker("D") + marker("A") + "$ ");
    expect(output.read()).toBe("test");
    await write(term, marker("C") + marker("D;0"));
    expect(output.read()).toBe("");
  });
});
