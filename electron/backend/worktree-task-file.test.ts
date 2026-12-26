import { describe, expect, test } from "vitest";
import { issueTopic, worktreeTaskMessage } from "./worktree-task-file.js";

const FILE = ".strideterm/task/task-0a1b2c3d.md";
const rest = `. The full task is in the file ${FILE}. Read that file first, then do what it says.`;

describe("issueTopic", () => {
  test.each([
    [42, "fix/42-login-redirect", "Issue 42 - login redirect"],
    [42, "issue-42", "Issue 42"],
    [42, "fix/issue_42_login", "Issue 42 - login"],
    [42, "fix/421-login", "Issue 42 - 421 login"],
    ["ENG-1", "feature/ENG-1-fix-login", "ENG-1 - fix login"],
    ["ENG-1", "feature/eng-1", "ENG-1"],
    ["ENG-1", "feature/%PATH%&calc", "ENG-1 - PATH calc"],
  ])("of %s on %s is %s", (issue, branch, topic) => {
    expect(issueTopic(issue, branch)).toBe(topic);
  });
});

describe("worktreeTaskMessage", () => {
  test.each([
    ["Oprav načítání seznamu pull requestů.\nPřidej test.", undefined, "Oprav načítání seznamu pull requestů"],
    ['\n  # Fix src/app.ts & "calc" %PATH%!\r\nmore', undefined, "Fix src app.ts calc PATH"],
    ["Fix the login", 12, "Issue 12 - Fix the login"],
    ["-- resume", undefined, "resume"],
    ["🎉\n---\nreal words", undefined, "real words"],
    ["🎉", 12, "Issue 12"],
    ["🎉", undefined, "Task"],
    ["e\u0301tat", undefined, "\u00e9tat"],
    ["x".repeat(80), undefined, "x".repeat(50)],
    [`${"word ".repeat(9)}overflowing tail`, undefined, "word ".repeat(9).trim()],
  ])("names %j (issue %s) %j", (text, issue, about) => {
    expect(worktreeTaskMessage(FILE, text, issue)).toBe(about + rest);
  });

  test("holds nothing cmd.exe or a shell reads, whatever the text is", () => {
    const every = Array.from({ length: 0x250 }, (_, code) => `a${String.fromCharCode(code)}b`).join(" ");
    for (const text of [every, ...every.split(" ")])
      expect(worktreeTaskMessage(FILE, text, 7)).toMatch(/^[\p{L}\p{N}][\p{L}\p{N} .:,/_-]*$/u);
  });
});
