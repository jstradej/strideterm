export interface AgentConversation {
  workspaceId: string;
  provider: "claude" | "codex" | "gemini";
  sessionId: string;
  cwd: string;
  updatedAt: string;
  liveViewId?: string;
}

export function isAgentSessionId(value: unknown): value is string {
  return typeof value === "string" && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value);
}

/** Never replay shell text, environment settings or flags from the original invocation. */
export function agentResumeCommand({ provider, sessionId }: Pick<AgentConversation, "provider" | "sessionId">): string {
  if (!isAgentSessionId(sessionId)) throw new Error("Invalid conversation ID.");
  switch (provider) {
    case "claude":
      return "claude --resume " + sessionId;
    case "codex":
      return "codex resume " + sessionId;
    case "gemini":
      return "gemini --resume " + sessionId;
    default:
      throw new Error("Unsupported conversation provider.");
  }
}
