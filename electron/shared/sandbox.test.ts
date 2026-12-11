import { describe, expect, it } from "vitest";
import { checkRegistryUrl, registrySecretRef } from "./registry.js";
import { detectSandboxAgent, isSandboxedPanel } from "./sandbox-eligibility.js";
import {
  findBlockedArgs,
  normalizeSandboxDomain,
  normalizeSandboxDomains,
  normalizeSandboxHostCommands,
  SANDBOX_MAX_WORKSPACE_DOMAINS,
  validateSandboxHostCommand,
  validateSandboxHostCommands,
} from "./sandbox.js";

describe("normalizeSandboxDomain", () => {
  it("accepts named hosts, wildcards and ports, lower-cased", () => {
    expect(normalizeSandboxDomain("Registry.Example.COM")).toBe("registry.example.com");
    expect(normalizeSandboxDomain("*.example.com")).toBe("*.example.com");
    expect(normalizeSandboxDomain("api.example.com:8443")).toBe("api.example.com:8443");
  });

  it("refuses everything that names a machine or 'everything'", () => {
    for (const bad of [
      "*",
      "*.com",
      "localhost",
      "10.0.0.1",
      "1.2.3.4:80",
      "example",
      "a b.com",
      "",
      "-a.com",
      "x.com:0",
      "x.com:70000",
    ]) {
      expect(normalizeSandboxDomain(bad), bad).toBeNull();
    }
    expect(normalizeSandboxDomain(42)).toBeNull();
  });

  it("de-duplicates and caps a list", () => {
    expect(normalizeSandboxDomains(["a.example.com", "A.example.com", "bad", 3])).toEqual(["a.example.com"]);
    const many = Array.from({ length: SANDBOX_MAX_WORKSPACE_DOMAINS + 20 }, (_, i) => `h${i}.example.com`);
    expect(normalizeSandboxDomains(many)).toHaveLength(SANDBOX_MAX_WORKSPACE_DOMAINS);
    expect(normalizeSandboxDomains("nope")).toEqual([]);
  });
});

describe("isSandboxedPanel", () => {
  const isolated = { sandboxEnabled: true, kind: "terminal" };

  it("wraps agent tabs of an isolated workspace only", () => {
    expect(isSandboxedPanel(isolated, { command: "claude --model opus" })).toBe(true);
    expect(isSandboxedPanel(isolated, { command: "codex" })).toBe(true);
    expect(isSandboxedPanel(isolated, { command: "gemini" })).toBe(true);
    expect(isSandboxedPanel(isolated, { command: "/usr/local/bin/opencode" })).toBe(true);
    expect(isSandboxedPanel(isolated, { command: "npm test" })).toBe(false);
    expect(isSandboxedPanel(isolated, { command: "" })).toBe(false);
  });

  it("never wraps a workspace that did not opt in, or a tab with its own launcher", () => {
    expect(isSandboxedPanel({ sandboxEnabled: false }, { command: "claude" })).toBe(false);
    expect(isSandboxedPanel(null, { command: "claude" })).toBe(false);
    expect(isSandboxedPanel(isolated, { command: "claude", launch: { kind: "ssh" } })).toBe(false);
  });

  it("wraps a shell tab only when it opted in, in an isolated workspace, without its own launcher", () => {
    expect(isSandboxedPanel(isolated, { command: "", sandboxShell: true })).toBe(true);
    expect(isSandboxedPanel(isolated, { command: "npm test", sandboxShell: true })).toBe(true);
    expect(isSandboxedPanel(isolated, { command: "", sandboxShell: false })).toBe(false);
    expect(isSandboxedPanel(isolated, { command: "" })).toBe(false);
    expect(isSandboxedPanel(isolated, { command: "", sandboxShell: true, launch: { kind: "ssh" } })).toBe(false);
    expect(isSandboxedPanel(isolated, { command: "__files__", sandboxShell: true })).toBe(false);
    expect(isSandboxedPanel({ sandboxEnabled: false, kind: "terminal" }, { command: "", sandboxShell: true })).toBe(
      false,
    );
    expect(isSandboxedPanel(null, { command: "", sandboxShell: true })).toBe(false);
  });

  it("wraps every Worker and Judge of a task, whatever they run, but not its dashboard", () => {
    const task = { sandboxEnabled: true, kind: "task" };
    expect(isSandboxedPanel(task, { command: "my-wrapper.sh" })).toBe(true);
    expect(isSandboxedPanel(task, { command: "__task-dashboard__" })).toBe(false);
  });

  it("detects the agent from the command's executable", () => {
    expect(detectSandboxAgent("C:\\tools\\gemini.cmd --yolo")).toBe("gemini");
    expect(detectSandboxAgent("claude mcp list")).toBeNull();
  });
});

describe("registry URLs", () => {
  it("accepts only an https URL without credentials, query or fragment", () => {
    expect(checkRegistryUrl("https://repo.example.com/maven/")).toEqual({
      ok: true,
      url: "https://repo.example.com/maven",
    });
    for (const bad of [
      "http://repo.example.com",
      "https://u:p@repo.example.com",
      "https://repo.example.com/?a=1",
      "https://x/#f",
      "nope",
      "",
    ]) {
      expect(checkRegistryUrl(bad).ok, bad).toBe(false);
    }
  });

  it("derives the secret reference from the id", () => {
    expect(registrySecretRef("abc")).toBe("registry:abc:secret");
  });
});

describe("host command validation", () => {
  const entry = (over: Record<string, unknown> = {}) => ({
    name: "admin",
    program: "/usr/local/bin/admin",
    fixedArgs: [],
    blockedArgs: [],
    ...over,
  });

  it("accepts a plain command and a script run by an interpreter", () => {
    expect(validateSandboxHostCommand(entry())).toBeNull();
    expect(validateSandboxHostCommand(entry({ program: "node", fixedArgs: ["/opt/cli.js"] }))).toBeNull();
    expect(
      validateSandboxHostCommand(entry({ program: "C:\\Program Files\\nodejs\\node.exe", fixedArgs: ["a.js"] })),
    ).toBeNull();
  });

  it("checks the name", () => {
    for (const name of ["", "-x", ".x", "a b", "a/b", "x".repeat(65), 7]) {
      expect(validateSandboxHostCommand(entry({ name }))).toMatch(/name/u);
    }
    for (const name of ["node", "Node", "bash", "git", "python3", "powershell", "cmd"]) {
      expect(validateSandboxHostCommand(entry({ name }))).toMatch(/cannot be a host command name/u);
    }
  });

  it("needs a script when the program is an interpreter, and the script is not an option", () => {
    expect(validateSandboxHostCommand(entry({ program: "node" }))).toMatch(/script/u);
    expect(validateSandboxHostCommand(entry({ program: "/usr/bin/python3.12", fixedArgs: [] }))).toMatch(/script/u);
    expect(validateSandboxHostCommand(entry({ program: "node.EXE", fixedArgs: ["-e", "x"] }))).toMatch(/script/u);
    expect(validateSandboxHostCommand(entry({ program: "py" }))).toMatch(/script/u);
    expect(validateSandboxHostCommand(entry({ program: "java", fixedArgs: ["-jar", "x.jar"] }))).toMatch(/wrapper/u);
    expect(validateSandboxHostCommand(entry({ program: "awk", fixedArgs: ["/x.awk"] }))).toBeNull();
    // A leading slash is a Windows option (`/c`), but a path on the other systems.
    expect(validateSandboxHostCommand(entry({ program: "py", fixedArgs: ["/c"] }), "win32")).toMatch(/script/u);
    expect(validateSandboxHostCommand(entry({ program: "python3", fixedArgs: ["/opt/x.py"] }), "linux")).toBeNull();
  });

  it("refuses programs that start other programs whatever their fixed arguments", () => {
    for (const [program, fixedArgs] of [
      ["cmd.exe", ["/c"]],
      ["C:\\Windows\\System32\\CMD.EXE", ["/c", "x.bat"]],
      ["env", ["A=1"]],
      ["/usr/bin/xargs", ["sh"]],
      ["bash", ["  "]],
      ["sudo", ["-n"]],
      ["nohup", []],
      ["powershell.exe", []],
      ["osascript", ["/x.scpt"]],
    ] as const) {
      expect(validateSandboxHostCommand(entry({ program, fixedArgs: [...fixedArgs] }))).toMatch(
        /starts other programs/u,
      );
    }
  });

  it("refuses a blocked entry that already sits in the fixed arguments", () => {
    expect(validateSandboxHostCommand(entry({ fixedArgs: ["--profile", "x"], blockedArgs: ["--profile  x"] }))).toMatch(
      /every run/u,
    );
    expect(validateSandboxHostCommand(entry({ fixedArgs: ["--profile"], blockedArgs: ["--profile x"] }))).toBeNull();
  });

  it("refuses .cmd and .bat on Windows only", () => {
    const cmd = entry({ program: "C:\\tools\\admin.CMD" });
    expect(validateSandboxHostCommand(cmd, "win32")).toMatch(/real \.exe/u);
    expect(validateSandboxHostCommand(entry({ program: "x.bat" }), "win32")).toMatch(/\.exe/u);
    expect(validateSandboxHostCommand(cmd, "darwin")).toBeNull();
    expect(validateSandboxHostCommand(cmd)).toBeNull();
  });

  it("refuses malformed shapes and oversized values", () => {
    expect(validateSandboxHostCommand(null)).toBeTruthy();
    expect(validateSandboxHostCommand(entry({ program: "  " }))).toBeTruthy();
    expect(validateSandboxHostCommand(entry({ fixedArgs: "x" }))).toBeTruthy();
    expect(validateSandboxHostCommand(entry({ fixedArgs: ["a\0b"] }))).toBeTruthy();
    expect(validateSandboxHostCommand(entry({ blockedArgs: ["   "] }))).toBeTruthy();
  });

  it("limits the list: unique names, at most 20", () => {
    expect(validateSandboxHostCommands([entry(), entry()])).toMatch(/twice/u);
    const many = Array.from({ length: 21 }, (_, index) => entry({ name: `c${index}` }));
    expect(validateSandboxHostCommands(many)).toMatch(/at most 20/u);
    expect(validateSandboxHostCommands(many.slice(0, 20))).toBeNull();
    expect(validateSandboxHostCommands(undefined)).toBeNull();
  });

  it("normalizes stored data by dropping what is invalid, never by inventing", () => {
    expect(normalizeSandboxHostCommands(undefined)).toEqual([]);
    expect(normalizeSandboxHostCommands("x")).toEqual([]);
    const out = normalizeSandboxHostCommands([
      entry({ blockedArgs: ["  config   show "] }),
      entry({ name: "bash" }),
      entry({ program: "node" }),
      entry(),
      { name: "half" },
    ]);
    expect(out).toEqual([
      { name: "admin", program: "/usr/local/bin/admin", fixedArgs: [], blockedArgs: ["config show"] },
    ]);
  });

  it("matches a blocked sequence contiguously anywhere in the arguments", () => {
    expect(findBlockedArgs(["secret", "get"], ["secret"])).toBe("secret");
    expect(findBlockedArgs(["x", "config", "show"], ["config show"])).toBe("config show");
    expect(findBlockedArgs(["config", "x", "show"], ["config show"])).toBeNull();
    expect(findBlockedArgs(["secrets"], ["secret"])).toBeNull();
    expect(findBlockedArgs([], ["secret"])).toBeNull();
  });
});
