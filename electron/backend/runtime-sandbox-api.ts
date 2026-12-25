import type { createRuntimeSessions } from "./runtime-sessions.js";
import type { AppState } from "../shared/types/state.js";

interface RuntimeSandboxApiCtx {
  getState: () => AppState;
  runtimeSandbox: ReturnType<typeof createRuntimeSessions>["runtimeSandbox"];
  runtimeCredentials: ReturnType<typeof createRuntimeSessions>["runtimeCredentials"];
}

/** The public API of agent isolation, registry connections and stored credentials. Desktop IPC only. */
export function createRuntimeSandboxApi(ctx: RuntimeSandboxApiCtx) {
  const { getState, runtimeSandbox, runtimeCredentials } = ctx;
  const api = {
    // Agent isolation and registry connections. Reached only through desktop IPC: the remote server
    // registers no counterpart, so a browser or phone can neither arm isolation nor widen what it reaches.
    sandboxGetStatus: (request: { force?: boolean; distro?: string } = {}) => runtimeSandbox.getStatus(request),
    sandboxInstallPrerequisites: (request: { distro?: string } = {}) => runtimeSandbox.installPrerequisites(request),
    sandboxListPending: () => {
      const automationIds = new Set(
        getState()
          .workspaces.filter((workspace) => workspace.kind === "automation")
          .map((workspace) => workspace.id),
      );
      for (const workspace of getState().workspaces)
        if (
          workspace.kind === "task" &&
          workspace.task?.parentWorkspaceId &&
          automationIds.has(workspace.task.parentWorkspaceId)
        )
          automationIds.add(workspace.id);
      const requests = [...runtimeSandbox.listPending(), ...runtimeSandbox.listAutomationRequests(automationIds)];
      return [...new Map(requests.map((request) => [request.id, request])).values()];
    },
    sandboxDecide: (request: { requestId: string; allow: boolean; remember?: boolean }) =>
      runtimeSandbox.decide(request),
    sandboxListDestinations: (request: { workspaceId: string }) => runtimeSandbox.listDestinations(request),
    sandboxSetDestinationRule: (request: Parameters<typeof runtimeSandbox.setDestinationRule>[0]) =>
      runtimeSandbox.setDestinationRule(request),
    registrySave: (input: Parameters<typeof runtimeSandbox.saveRegistry>[0], windowId?: string) =>
      runtimeSandbox.saveRegistry(input, windowId),
    registryDelete: (connectionId: string, windowId?: string) => runtimeSandbox.deleteRegistry(connectionId, windowId),
    registryTest: (request: { connectionId: string; probePath?: string }, windowId?: string) =>
      runtimeSandbox.testRegistry(request, windowId),
    credentialsList: () => runtimeCredentials.list(),
    credentialsRemove: (ref: string) => runtimeCredentials.remove(ref),
    credentialsRemoveOrphans: () => runtimeCredentials.removeOrphans(),
  };
  return { api };
}
