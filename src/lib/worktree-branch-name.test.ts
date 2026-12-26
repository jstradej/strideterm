import { describe, expect, test } from "vitest";
import { branchNameFromPrompt } from "./worktree-branch-name.js";

describe("branchNameFromPrompt", () => {
  test("strips diacritics and punctuation from Czech text", () => {
    expect(branchNameFromPrompt("Oprav načítání")).toBe("oprav-nacitani");
    expect(branchNameFromPrompt("  Řešit ŽLUŤOUČKÉHO koně: v1.2 (/api)!  ")).toBe("resit-zlutouckeho-kone-v1-2-api");
  });

  test("cuts at a word boundary at about 40 characters", () => {
    const name = branchNameFromPrompt("Add pagination to the pull request inbox and remember the page");
    expect(name).toBe("add-pagination-to-the-pull-request-inbox");
    expect(name.length).toBeLessThanOrEqual(40);
    expect(branchNameFromPrompt("x".repeat(80))).toBe("x".repeat(40));
  });

  test("numbers a name that is taken, also by a slashed branch's folder", () => {
    expect(branchNameFromPrompt("Fix login", ["fix-login", "FIX-LOGIN-2"])).toBe("fix-login-3");
    expect(branchNameFromPrompt("Fix login", ["fix/login"])).toBe("fix-login-2");
    expect(branchNameFromPrompt("HEAD")).toBe("head-2");
  });

  test("is empty when the text has nothing usable", () => {
    expect(branchNameFromPrompt("")).toBe("");
    expect(branchNameFromPrompt("… ??? 日本")).toBe("");
  });
});
