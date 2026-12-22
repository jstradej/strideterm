import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { localAttachmentRoot } from "./attachment-root.js";
import { normalizeState } from "./default-state.js";
import { expandWorkspaceHome } from "./workspace-path.js";

describe("workspace home paths", () => {
  test.each(["/Users/Alex Smith", "/home/alex"])("expands POSIX paths under %s", (home) => {
    expect(expandWorkspaceHome("~", home, path.posix)).toBe(home);
    expect(expandWorkspaceHome("~/", home, path.posix)).toBe(home);
    expect(expandWorkspaceHome("~//works/./app/", home, path.posix)).toBe(home + "/works/app");
    expect(expandWorkspaceHome("~\\literal", home, path.posix)).toBe("~\\literal");
  });

  test.each(["C:\\Users\\Alex Smith", "\\\\server\\homes\\alex"])("uses Windows separators under %s", (home) => {
    expect(expandWorkspaceHome("~", home, path.win32)).toBe(home);
    for (const input of ["~/works/app", "~\\works\\app", "~/works\\app/"]) {
      expect(expandWorkspaceHome(input, home, path.win32)).toBe(home + "\\works\\app");
    }
  });

  test.each(["", "~alex/app", "repo/~/src", "relative", "/tmp/~", "C:\\works", "\\\\server\\share"])(
    "leaves other paths unchanged: %s",
    (input) => {
      expect(expandWorkspaceHome(input)).toBe(input);
    },
  );

  test("repairs saved workspace roots for attachments and terminals without rewriting SSH paths", () => {
    const state = normalizeState({
      workspaces: [
        {
          id: "local",
          cwd: "~/works/",
          gitRoots: ["~/works/app"],
          activeRootPath: "~/works/app",
          panels: [{ id: "shell", cwd: "~/works/app" }],
        },
        { id: "ssh", panels: [{ id: "remote", launch: { kind: "ssh", remoteCwd: "~/remote" } }] },
      ],
    });
    const [local, ssh] = state.workspaces;
    const root = path.join(os.homedir(), "works");
    expect(localAttachmentRoot(local)).toBe(root);
    expect(local.panels[0].cwd).toBe(path.join(root, "app"));
    expect(local.gitRoots).toEqual([path.join(root, "app").replace(/\\/g, "/")]);
    expect(local.activeRootPath).toBe(path.join(root, "app"));
    expect(ssh.panels[0].launch).toMatchObject({ remoteCwd: "~/remote" });
    expect(normalizeState(state).workspaces[0].cwd).toBe(root);
  });
});
