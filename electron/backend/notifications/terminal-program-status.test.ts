import { describe, expect, test } from "vitest";
import { Terminal } from "@xterm/xterm";
import { ProgramStatusAddon } from "@xterm/addon-program-status";
import { ProgramStatusStream } from "./terminal-program-status.js";

function report(data: string, end = "\x1b\\") {
  return `\x1b]7501;${data}${end}`;
}

describe("OSC 7501 program status", () => {
  test.each(["\x07", "\x1b\\", "\x9c"])("every split of a report ending with %j", (end) => {
    const packet = report("state=blocked:app=codex:kind=permission:id=startup/trust", end);
    for (let i = 0; i <= packet.length; i++) {
      const stream = new ProgramStatusStream();
      expect(stream.feed("before" + packet.slice(0, i)) + stream.feed(packet.slice(i) + "after")).toBe("beforeafter");
      expect(stream.status).toBe("permission");
      stream.dispose();
    }
  });

  test("preserves unrelated traffic and strips only complete status frames from detector input", () => {
    const stream = new ProgramStatusStream();
    const prefix = "A\x1b[0m\x1b]9;Question requested\x07\x1b]133;C\x07";
    const suffix = "B\x1b]9;4;1;42\x1b\\\x1b]133;D;0\x07C";
    const chunks = prefix + report("state=working") + report("state=blocked:kind=auth") + suffix;
    expect(Array.from(chunks, (c) => stream.feed(c)).join("")).toBe(prefix + suffix);
    expect(stream.status).toBe("auth");
    expect(stream.feed(report("?"))).toBe("");
    expect(stream.status).toBe("auth");
    expect(stream.feed("\x1b") + stream.feed("c")).toBe("\x1bc");
    expect(stream.status).toBeUndefined();
  });

  test("retains a blocking child when the parent redraws and only retires the indicated subtree", () => {
    const stream = new ProgramStatusStream();
    const send = (data: string) => {
      stream.feed(report(data));
      return stream.status;
    };
    expect(send("state=working:app=codex")).toBe("working");
    expect(send("state=blocked:kind=permission:id=startup/trust")).toBe("permission");
    expect(send("state=blocked:kind=question:id=tools/second")).toBe("question");
    expect(send("state=working:app=codex")).toBe("question");
    expect(send("state=clear:id=startup")).toBe("question");
    expect(send("state=clear:id=tools/second")).toBe("working");
    expect(send("state=blocked")).toBe("blocked");
    expect(send("state=done")).toBe("done");
    expect(send("state=idle")).toBe("idle");
    expect(send("state=error")).toBe("error");
    expect(send("state=clear")).toBeUndefined();
  });

  test("bounded recovery from broken, cancelled or oversized reports", () => {
    const stream = new ProgramStatusStream();
    stream.feed(report("state=working"));
    for (const bad of [
      "state=unknown",
      "state=clear:id=a//b",
      "state=error:msg=Z",
      "state=error:" + "a".repeat(4096),
    ]) {
      expect(stream.feed(report(bad))).toBe("");
      expect(stream.status).toBe("working");
    }
    expect(stream.feed("\x1b]7501;state=error:" + "x".repeat(10000))).toBe("");
    expect(stream.feed("y".repeat(20000) + "\x1b")).toBe("");
    expect(stream.feed("\\visible")).toBe("visible");
    expect(stream.status).toBe("working");
    expect(stream.feed("\x1b]7501;state=error\x18more")).toBe("more");
    expect(stream.feed("\x1b]7501;state=bad" + report("state=done"))).toBe("");
    expect(stream.status).toBe("done");
  });

  test("opt-out and hook boundaries discard a split report but not the following output", () => {
    const stream = new ProgramStatusStream();
    expect(stream.feed("\x1b]7501;state=blocked:kind=")).toBe("");
    stream.forget();
    expect(stream.feed("permission\x07output")).toBe("output");
    expect(stream.status).toBeUndefined();
    expect(stream.feed(report("state=error", "\x07"), false)).toBe("");
    expect(stream.status).toBeUndefined();
    expect(stream.feed("\x1b]7501;state=error\nnormal output")).toBe("\nnormal output");
    stream.feed(report("state=working"));
    expect(stream.status).toBe("working");
  });

  test("the pinned addon works on our installed xterm and agrees with the live PTY adapter", async () => {
    const terminal = new Terminal({ allowProposedApi: true });
    const addon = new ProgramStatusAddon();
    const stream = new ProgramStatusStream();
    try {
      terminal.loadAddon(addon);
      for (const chunk of [
        report("state=working:app=codex"),
        "\x1b]7501;state=bl",
        "ocked:kind=permission:id=startup/trust\x1b",
        "\\",
        report("state=clear:id=startup"),
        report("state=done"),
        "\x1bc",
      ]) {
        await new Promise<void>((resolve) => terminal.write(chunk, resolve));
        stream.feed(chunk);
        // xterm fires its handler on ESC. Wait for the full ST before
        // comparing with the PTY adapter, which requires the trailing slash.
        if (chunk.endsWith("\x1b")) continue;
        const current = addon.records.at(-1);
        expect(stream.status).toBe(current?.kind ?? current?.state);
      }
    } finally {
      stream.dispose();
      terminal.dispose();
    }
  });
});
