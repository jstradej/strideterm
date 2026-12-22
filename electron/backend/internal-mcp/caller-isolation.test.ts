import { describe, expect, it } from "vitest";
import type { WorkspaceState } from "../../shared/types/state.js";
import { assertWithinCaller, callerIsolationOf, isolateForCaller } from "./caller-isolation.js";

const command = (name: string) => ({ name, program: `/usr/bin/${name}`, fixedArgs: [], blockedArgs: [] });

const workspace = (patch: Partial<WorkspaceState> = {}) =>
  ({ id: "ws", name: "Work", panels: [], ...patch }) as unknown as WorkspaceState;

const caller = callerIsolationOf(
  workspace({
    sandboxEnabled: true,
    sandboxAllowedDomains: ["a.test", "b.test"],
    sandboxBlockedDomains: ["x.test"],
    sandboxHostCommands: [command("one")] as never,
  }),
)!;

describe("isolation inherited from an isolated caller", () => {
  it("is nothing for a caller that is not isolated", () => {
    expect(callerIsolationOf(workspace())).toBeNull();
  });

  it("replaces the unused lists of a workspace that is not isolated with the caller's", () => {
    const created = workspace({
      sandboxAllowedDomains: ["wide.test"],
      sandboxKeychainRead: true,
      sandboxHostCommands: [command("two")] as never,
      sshMcpEnabled: true,
      internalMcpEnabled: true,
      panels: [{ id: "p", sshMcpEnabled: true }] as never,
    });
    isolateForCaller(created, caller);
    expect(created).toMatchObject({
      sandboxEnabled: true,
      sandboxAllowedDomains: ["a.test", "b.test"],
      sandboxBlockedDomains: ["x.test"],
      sandboxKeychainRead: false,
      sshMcpEnabled: false,
      internalMcpEnabled: false,
    });
    expect(created.sandboxHostCommands?.map((item) => item.name)).toEqual(["one"]);
    expect(created.panels[0]).not.toHaveProperty("sshMcpEnabled");
    expect(() => assertWithinCaller(created, caller)).not.toThrow();
  });

  it("leaves no tab that would start on the host by itself", () => {
    const created = workspace({
      panels: [
        { id: "a", command: "claude", startup: "default" },
        { id: "s", command: "npm run dev", startup: "default" },
        { id: "l", command: "", startup: "default", launch: { file: "tool", args: [] } },
      ] as never,
    });
    isolateForCaller(created, caller);
    expect(created.panels.map((panel) => [panel.sandboxShell, panel.startup])).toEqual([
      [undefined, "default"],
      [true, "default"],
      [undefined, "manual"],
    ]);
  });

  it("keeps only what both hold when the new workspace is already isolated", () => {
    const created = workspace({ sandboxEnabled: true, sandboxAllowedDomains: ["b.test", "wide.test"] });
    isolateForCaller(created, caller);
    expect(created.sandboxAllowedDomains).toEqual(["b.test"]);
    expect(created.sandboxHostCommands).toEqual([]);
  });

  it.each<[string, Partial<WorkspaceState>]>([
    ["is not isolated", {}],
    ["reaches more", { sandboxEnabled: true, sandboxAllowedDomains: ["wide.test"] }],
    ["reads the Keychain", { sandboxEnabled: true, sandboxKeychainRead: true }],
    ["runs another host command", { sandboxEnabled: true, sandboxHostCommands: [command("two")] as never }],
    ["has SSH tools", { sandboxEnabled: true, sshMcpEnabled: true }],
  ])("refuses an existing workspace that %s", (_label, patch) => {
    expect(() => assertWithinCaller(workspace(patch), caller)).toThrow("is isolated");
  });
});
