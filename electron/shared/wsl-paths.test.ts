import { describe, expect, it } from "vitest";
import { windowsPathToWsl, wslPathToWindows } from "./wsl-paths.js";

describe("wslPathToWindows", () => {
  it("maps /mnt/<drive> to the drive", () => {
    expect(wslPathToWindows("/mnt/c/work/x")).toBe("C:\\work\\x");
    expect(wslPathToWindows("/mnt/d")).toBe("D:\\");
    expect(wslPathToWindows("/mnt/d/", "Ubuntu")).toBe("D:\\");
  });

  it("maps any other absolute path under the distro's UNC share", () => {
    expect(wslPathToWindows("/home/me/p", "Ubuntu")).toBe("\\\\wsl.localhost\\Ubuntu\\home\\me\\p");
    expect(wslPathToWindows("/", "Ubuntu")).toBe("\\\\wsl.localhost\\Ubuntu\\");
    expect(wslPathToWindows("/mnt/wsl/x", "Ubuntu")).toBe("\\\\wsl.localhost\\Ubuntu\\mnt\\wsl\\x");
  });

  it("refuses what it cannot place", () => {
    expect(wslPathToWindows("/home/me")).toBeNull();
    expect(wslPathToWindows("relative/path", "Ubuntu")).toBeNull();
    expect(wslPathToWindows("/a\0b", "Ubuntu")).toBeNull();
  });

  it("folds dot segments, so the result stays where the path said", () => {
    expect(wslPathToWindows("/home/me/../you/./p", "Ubuntu")).toBe("\\\\wsl.localhost\\Ubuntu\\home\\you\\p");
    expect(wslPathToWindows("/mnt/c/a/../../..", "Ubuntu")).toBe("\\\\wsl.localhost\\Ubuntu\\");
  });

  it("is the inverse of windowsPathToWsl", () => {
    for (const windows of ["C:\\work\\x", "\\\\wsl.localhost\\Ubuntu\\home\\me"]) {
      const mapped = windowsPathToWsl(windows)!;
      expect(wslPathToWindows(mapped.path, mapped.distro)).toBe(windows);
    }
  });
});
