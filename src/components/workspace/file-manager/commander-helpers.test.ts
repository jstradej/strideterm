import { describe, it, expect } from "vitest";
import { isAbsolutePathText, rootRelativePath } from "./commander-helpers.js";

describe("rootRelativePath", () => {
  it("maps POSIX paths under the root and rejects the rest", () => {
    expect(rootRelativePath("/home/u/repo", "/home/u/repo", "linux")).toBe("");
    expect(rootRelativePath("/home/u/repo", "'/home/u/repo/src/a.ts'", "linux")).toBe("src/a.ts");
    expect(rootRelativePath("/home/u/repo", "/home/u/Repo/src", "linux")).toBeNull();
    expect(rootRelativePath("/home/u/repo", "/home/u/repo2/src", "linux")).toBeNull();
    expect(rootRelativePath("/home/u/repo", "src/./inner/", "linux")).toBe("src/inner");
  });

  it("compares Windows paths without case and accepts either separator", () => {
    expect(rootRelativePath("C:\\work\\repo", "c:/Work/repo/src\\A.ts", "win32")).toBe("src/A.ts");
    expect(rootRelativePath("C:\\work\\repo", "D:\\work\\repo\\src", "win32")).toBeNull();
    expect(rootRelativePath("\\\\server\\share\\repo", "\\\\server\\share\\repo\\docs", "win32")).toBe("docs");
  });

  it("never resolves a parent segment", () => {
    expect(rootRelativePath("/repo", "/repo/../etc/passwd", "linux")).toBeNull();
    expect(rootRelativePath("/repo", "../outside", "linux")).toBeNull();
  });
});

describe("isAbsolutePathText", () => {
  it("accepts drive, UNC and POSIX paths, quoted or not, and nothing else", () => {
    for (const text of ["C:\\work", "c:/work", '"/home/u"', "\\\\server\\share", "/"]) {
      expect(isAbsolutePathText(text), text).toBe(true);
    }
    for (const text of ["src/a.ts", "hunter2", "https://example.com/x", "~/x", ""]) {
      expect(isAbsolutePathText(text), text).toBe(false);
    }
  });
});
