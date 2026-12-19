/** Canonical lifecycle event registrations shared by hook config and UI. */
export const CLAUDE_HOOK_EVENTS = Object.freeze([
  "Notification",
  "SessionStart",
  "Stop",
  "Interrupt",
  "StopFailure",
  "ElicitationResult",
  "SessionEnd",
  "SubagentStart",
  "SubagentStop",
  "TaskCreated",
  "TaskCompleted",
  "TeammateIdle",
  "PermissionDenied",
  "PostToolBatch",
  "UserPromptSubmit",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
] as const);

/** Codex uses the same keys except permission requests get a private dispatch alias. */
export const CODEX_HOOK_EVENT_MAP: Readonly<Record<string, string>> = Object.freeze({
  Stop: "Stop",
  UserPromptSubmit: "UserPromptSubmit",
  Interrupt: "Interrupt",
  SessionEnd: "SessionEnd",
  SubagentStart: "SubagentStart",
  SubagentStop: "SubagentStop",
  PermissionRequest: "CodexPermissionRequest",
  PostToolUse: "PostToolUse",
  PreModelRequest: "PreModelRequest",
  PostModelRequest: "PostModelRequest",
  SessionStart: "SessionStart",
});
export const CODEX_HOOK_EVENTS = Object.freeze(Object.keys(CODEX_HOOK_EVENT_MAP));

/**
 * Builds the shared nested hook-entry shape used by Claude and Codex. The
 * hook/event name is passed as argv[2] so one notify.mjs script handles every
 * hook type.
 */
export function buildNestedCommandEntry(notifyScriptPath: string, canonicalName: string) {
  const normalized = notifyScriptPath.replace(/\\/g, "/");
  return {
    matcher: "",
    hooks: [
      {
        type: "command",
        command: `node "${normalized}" ${canonicalName}`,
        timeout: 5,
      },
    ],
  };
}

export function buildCodexHookEntry(scriptPath: string, canonicalName: string) {
  const entry = buildNestedCommandEntry(scriptPath, canonicalName);
  if (["Interrupt", "SessionEnd"].includes(canonicalName)) {
    entry.hooks[0].timeout = 3;
  }
  return entry;
}
