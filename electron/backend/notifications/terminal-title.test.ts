import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAgentTopic } from "../../shared/agent-topic.js";
import { TerminalTitleStream } from "./terminal-title.js";

const capture = JSON.parse(
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed fixture URL
  readFileSync(new URL("./__fixtures__/claude-code-tui-answer.json", import.meta.url), "utf8"),
) as { direct: string; shell: string };

function titles(chunks: Iterable<string>): string[] {
  const stream = new TerminalTitleStream();
  const found: string[] = [];
  for (const chunk of chunks) {
    const title = stream.feed(chunk);
    if (title !== undefined) found.push(title);
  }
  return found;
}

describe("TerminalTitleStream", () => {
  it("finds OSC 0 and 2 titles split at any position, with every terminator", () => {
    const data = "a\u001b]0;one\u0007b\u001b]2;two\u001b\\c\u001b]0;three\u009cd\u001b]2;\u0007";
    expect(titles(data)).toEqual(["one", "two", "three", ""]);
    for (let at = 0; at <= data.length; at++) {
      expect(titles([data.slice(0, at), data.slice(at)]).at(-1)).toBe("");
    }
    expect(titles([data])).toEqual([""]);
  });

  it("ignores other OSC numbers", () => {
    expect(titles(["\u001b]1;a\u0007\u001b]7;b\u0007\u001b]133;D;0\u0007\u001b]7501;x\u001b\\"])).toEqual([]);
  });

  it("drops an aborted title and keeps reading", () => {
    for (const abort of ["\r", "\n", "\u0018", "\u001a", "\u001b[0m"]) {
      expect(titles([`\u001b]0;bad${abort}\u0007\u001b]0;good\u0007`])).toEqual(["good"]);
    }
    expect(titles(["\u001b]0;bad\u001b]0;good\u0007"])).toEqual(["good"]);
  });

  it("bounds an unfinished sequence", () => {
    expect(titles(["\u001b]0;", "x".repeat(3000), "\u0007", "\u001b]0;next\u0007"])).toEqual(["next"]);
  });

  it.each([
    ["direct", "Věty o dnešním dni"],
    ["shell", "Popis dnešního dne"],
  ] as const)("follows the topic through a real Claude Code session (%s)", (key, expected) => {
    const chunks = capture[key].match(/[\s\S]{1,7}/g)!;
    const topics = titles(chunks).map((title) => parseAgentTopic(title)?.text ?? null);
    expect(topics).toContain(expected);
    expect(topics.at(-1)).toBeNull();
  });
});
