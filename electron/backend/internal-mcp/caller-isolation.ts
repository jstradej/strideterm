import { cloneSandboxHostCommands } from "../../shared/sandbox.js";
import { detectSandboxAgent } from "../../shared/sandbox-eligibility.js";
import type { WorkspaceState } from "../../shared/types/state.js";

/** What an isolated caller holds: the most a workspace it starts development in may hold. */
export type CallerIsolation = Pick<
  WorkspaceState,
  | "sandboxAllowedDomains"
  | "sandboxBlockedDomains"
  | "sandboxKeychainRead"
  | "sandboxHostCommands"
  | "sshMcpEnabled"
  | "internalMcpEnabled"
>;

/** Null for a caller that is not isolated: nothing about its request changes. */
export function callerIsolationOf(workspace: WorkspaceState | undefined): CallerIsolation | null {
  if (workspace?.sandboxEnabled !== true) return null;
  return {
    sandboxAllowedDomains: [...(workspace.sandboxAllowedDomains ?? [])],
    sandboxBlockedDomains: [...(workspace.sandboxBlockedDomains ?? [])],
    sandboxKeychainRead: workspace.sandboxKeychainRead === true,
    sandboxHostCommands: cloneSandboxHostCommands(workspace.sandboxHostCommands),
    sshMcpEnabled: workspace.sshMcpEnabled === true,
    internalMcpEnabled: workspace.internalMcpEnabled === true,
  };
}

const commandKeys = (commands: WorkspaceState["sandboxHostCommands"]) =>
  new Set(cloneSandboxHostCommands(commands).map((command) => JSON.stringify(command)));

/**
 * Isolates a workspace created for an isolated caller. Lists an isolated workspace already has stay only where
 * the caller has them too; those of a workspace that is not isolated mean nothing and give way to the caller's.
 */
export function isolateForCaller(workspace: WorkspaceState, caller: CallerIsolation): void {
  const own = workspace.sandboxEnabled === true;
  const blocked = new Set([...(workspace.sandboxBlockedDomains ?? []), ...(caller.sandboxBlockedDomains ?? [])]);
  const ownDomains = new Set(workspace.sandboxAllowedDomains ?? []);
  const ownCommands = commandKeys(workspace.sandboxHostCommands);
  workspace.sandboxEnabled = true;
  workspace.sandboxAllowedDomains = (caller.sandboxAllowedDomains ?? []).filter(
    (domain) => !blocked.has(domain) && (!own || ownDomains.has(domain)),
  );
  workspace.sandboxBlockedDomains = [...blocked];
  workspace.sandboxKeychainRead =
    caller.sandboxKeychainRead === true && (!own || workspace.sandboxKeychainRead === true);
  workspace.sandboxHostCommands = cloneSandboxHostCommands(caller.sandboxHostCommands).filter(
    (command) => !own || ownCommands.has(JSON.stringify(command)),
  );
  workspace.sshMcpEnabled = workspace.sshMcpEnabled === true && caller.sshMcpEnabled === true;
  workspace.internalMcpEnabled = workspace.internalMcpEnabled === true && caller.internalMcpEnabled === true;
  if (caller.sshMcpEnabled !== true) for (const panel of workspace.panels) delete panel.sshMcpEnabled;
  // Other tabs would run on the host, in a checkout the isolated caller can write to.
  for (const panel of workspace.panels) {
    if (detectSandboxAgent(panel.command)) continue;
    // A tab with its own launcher is never sandboxed, so it waits for the user.
    if (panel.launch) panel.startup = "manual";
    else panel.sandboxShell = true;
  }
}

/** An existing workspace is the user's: it is not rewritten, so it has to be within the caller's limits as it is. */
export function assertWithinCaller(workspace: WorkspaceState, caller: CallerIsolation): void {
  const domains = new Set(caller.sandboxAllowedDomains ?? []);
  const commands = commandKeys(caller.sandboxHostCommands);
  const wider =
    workspace.sandboxEnabled !== true ||
    (workspace.sandboxAllowedDomains ?? []).some((domain) => !domains.has(domain)) ||
    (workspace.sandboxKeychainRead === true && caller.sandboxKeychainRead !== true) ||
    [...commandKeys(workspace.sandboxHostCommands)].some((command) => !commands.has(command)) ||
    (caller.sshMcpEnabled !== true &&
      (workspace.sshMcpEnabled === true || workspace.panels.some((panel) => panel.sshMcpEnabled === true)));
  if (wider)
    throw new Error(
      `The calling workspace is isolated, and the existing workspace "${workspace.name}" is not isolated at least as strictly. Choose another branch name.`,
    );
}
