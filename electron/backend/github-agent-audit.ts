import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Marks every GitHub request made inside `run` as made by an agent through the internal MCP, so the audit log can
 * tell it from the user's own click. `userInitiated` stays true for those requests (they are actions, not polling);
 * this is what separates them.
 */
const agentAuditOrigin = new AsyncLocalStorage<{ sessionId: string }>();

export function runAsGitHubAgent<T>(sessionId: string, fn: () => T): T {
  return agentAuditOrigin.run({ sessionId }, fn);
}

/** The audit `details` fields for the current request when it was made by an agent, else nothing. */
export function gitHubAgentAuditDetails(): { origin: "agent"; sessionId: string } | undefined {
  const store = agentAuditOrigin.getStore();
  return store ? { origin: "agent", sessionId: store.sessionId } : undefined;
}
