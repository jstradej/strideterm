import {
  automationCreateSchema,
  automationUpdateSchema,
  automationSetEnabledSchema,
  automationRunNowSchema,
  automationRunRefSchema,
  automationRunsSchema,
  automationDeleteRunsSchema,
  automationSetPausedSchema,
} from "../shared/automation-api.js";
import { type ipcMain, dialog, BrowserWindow } from "electron";
import { type Runtime } from "./ipc-support.js";
import {
  AGENT_HANDOFF_OPTIONS_CHANNEL,
  agentHandoffOptionsSchema,
  START_AGENT_HANDOFF_CHANNEL,
  startAgentHandoffSchema,
} from "../shared/agent-handoff.js";
import { discoverUsageProfiles } from "./agent-usage/discover-profiles.js";
import { withOperationPromise } from "./effect/runtime.js";
import {
  validateIpc,
  agentUsageSettingsPatchSchema,
  usageHistoryQuerySchema,
  sandboxDecisionSchema,
  sandboxDestinationRuleSchema,
  sandboxDestinationsRequestSchema,
  sandboxInstallRequestSchema,
  sandboxStatusRequestSchema,
  approvalAuditLogQuerySchema,
  approvalAuditLogDeleteSchema,
  operationDiscardSchema,
  approvalAuditLogStatsSchema,
  taskWorkspaceCreateSchema,
  taskWorkspaceActionSchema,
  taskRejectVerdictSchema,
  taskResendInstructionSchema,
  taskUpdateDescriptionSchema,
  taskUpdateSettingsSchema,
  taskRecoveryResolveSchema,
  taskCompanionCreateSchema,
  taskCompanionAnswerSchema,
} from "./ipc-schemas.js";

export interface AgentIpcCtx {
  runtime: Runtime;
  handle: (channel: string, listener: Parameters<typeof ipcMain.handle>[1]) => void;
  getWindowIdByWebContentsId: ((webContentsId: number) => string | undefined) | undefined;
}

export function registerAgentIpc(ctx: AgentIpcCtx): void {
  const { runtime, handle, getWindowIdByWebContentsId } = ctx;

  handle("agent-usage:read", (_event, sessionId: unknown, forceRefresh: unknown) =>
    runtime.readAgentUsage(typeof sessionId === "string" ? sessionId : undefined, forceRefresh === true),
  );
  handle("agent-usage:settings:update", (_event, patch: unknown) =>
    runtime.updateAgentUsageSettings(validateIpc(agentUsageSettingsPatchSchema, patch, "agent-usage:settings:update")),
  );
  handle("agent-conversations:list", (event) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id);
    if (!windowId) throw new Error("Conversation history requires an owning window.");
    return runtime.listAgentConversations(windowId);
  });
  handle("agent-usage:history:series", () => runtime.listUsageHistorySeries());
  handle("agent-usage:history:query", (_event, query: unknown) =>
    runtime.queryUsageHistory(validateIpc(usageHistoryQuerySchema, query, "agent-usage:history:query")),
  );
  handle("agent-usage:add-profile", async (event, provider: unknown, candidateId: unknown) => {
    if (provider !== "claude" && provider !== "codex") throw new Error("Unsupported account provider.");
    let directory: string;
    if (candidateId !== undefined) {
      const candidates = await discoverUsageProfiles(runtime.usageAccounts.listProfiles());
      const candidate = candidates.find((item) => item.id === candidateId && item.provider === provider);
      if (!candidate) throw new Error("This profile folder is no longer available. Refresh Usage to check again.");
      directory = candidate.directory;
    } else {
      const owner = BrowserWindow.fromWebContents(event.sender);
      const options: Electron.OpenDialogOptions = {
        title:
          provider === "claude"
            ? "Choose a signed-in Claude configuration folder"
            : "Choose a signed-in Codex home folder",
        properties: ["openDirectory", "showHiddenFiles"],
      };
      const picked = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
      if (picked.canceled || !picked.filePaths[0]) return false;
      directory = picked.filePaths[0];
    }
    runtime.usageAccounts.addProfile(provider, directory);
    runtime.invalidateUsageAccounts();
    return true;
  });
  handle("agent-usage:remove-profile", (_event, id: unknown) => {
    if (typeof id !== "string" || !id || id.length > 256) throw new Error("Invalid usage account.");
    runtime.usageAccounts.removeProfile(id);
    runtime.invalidateUsageAccounts();
  });
  // Agent isolation and private registries: desktop only. The remote server registers no counterpart, so a browser
  // or phone can neither turn isolation on, install its prerequisites, answer for a sandbox nor connect a registry.
  handle("sandbox:status", async (_event, payload) =>
    runtime.sandboxGetStatus(validateIpc(sandboxStatusRequestSchema, payload ?? {}, "sandbox:status")),
  );
  handle("sandbox:install", async (_event, payload) =>
    runtime.sandboxInstallPrerequisites(validateIpc(sandboxInstallRequestSchema, payload ?? {}, "sandbox:install")),
  );
  handle("sandbox:requests", async () => runtime.sandboxListPending());
  handle("sandbox:decide", async (_event, payload) =>
    runtime.sandboxDecide(validateIpc(sandboxDecisionSchema, payload, "sandbox:decide")),
  );
  handle("sandbox:destinations", async (_event, payload) =>
    runtime.sandboxListDestinations(validateIpc(sandboxDestinationsRequestSchema, payload, "sandbox:destinations")),
  );
  handle("sandbox:destination-rule", async (_event, payload) =>
    runtime.sandboxSetDestinationRule(validateIpc(sandboxDestinationRuleSchema, payload, "sandbox:destination-rule")),
  );
  handle(START_AGENT_HANDOFF_CHANNEL, async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: START_AGENT_HANDOFF_CHANNEL }, () =>
      runtime.startAgentHandoff(validateIpc(startAgentHandoffSchema, payload, START_AGENT_HANDOFF_CHANNEL), windowId),
    );
  });
  handle(AGENT_HANDOFF_OPTIONS_CHANNEL, async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: AGENT_HANDOFF_OPTIONS_CHANNEL }, () =>
      runtime.getAgentHandoffOptions(
        validateIpc(agentHandoffOptionsSchema, payload, AGENT_HANDOFF_OPTIONS_CHANNEL),
        windowId,
      ),
    );
  });
  handle("approvals:audit-log:query", async (_event, payload) =>
    withOperationPromise({ opId: "approvals:audit-log:query" }, () =>
      runtime.queryApprovalAuditLog(validateIpc(approvalAuditLogQuerySchema, payload, "approvals:audit-log:query")),
    ),
  );
  // Desktop only, on purpose: remote-server.ts registers no counterpart. A
  // remote client may read this trail but never erase it.
  handle("approvals:audit-log:delete", async (_event, payload) =>
    withOperationPromise({ opId: "approvals:audit-log:delete" }, () =>
      runtime.deleteApprovalAuditEntries(
        validateIpc(approvalAuditLogDeleteSchema, payload, "approvals:audit-log:delete"),
      ),
    ),
  );
  // Desktop only: a failed operation keeps its record (and its idempotency key) until a person drops it.
  handle("operation:discard", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "operation:discard" }, () =>
      runtime.discardOperation(validateIpc(operationDiscardSchema, payload, "operation:discard").operationId, windowId),
    );
  });
  handle("approvals:audit-log:stats", async (_event, payload) =>
    withOperationPromise({ opId: "approvals:audit-log:stats" }, () =>
      runtime.getApprovalAuditStats(validateIpc(approvalAuditLogStatsSchema, payload, "approvals:audit-log:stats")),
    ),
  );
  handle("claude-hook:configure", async () =>
    withOperationPromise({ opId: "claude-hook:configure" }, () => runtime.configureClaudeHook()),
  );
  handle("claude-hook:remove", async () =>
    withOperationPromise({ opId: "claude-hook:remove" }, () => runtime.removeClaudeHook()),
  );
  handle("claude-hook:status", async () =>
    withOperationPromise({ opId: "claude-hook:status" }, () => runtime.getClaudeHookStatus()),
  );
  handle("claude-hook:test", async () =>
    withOperationPromise({ opId: "claude-hook:test" }, () => runtime.testClaudeHook()),
  );
  handle("gemini-hook:configure", async () =>
    withOperationPromise({ opId: "gemini-hook:configure" }, () => runtime.configureGeminiHook()),
  );
  handle("gemini-hook:remove", async () =>
    withOperationPromise({ opId: "gemini-hook:remove" }, () => runtime.removeGeminiHook()),
  );
  handle("gemini-hook:status", async () =>
    withOperationPromise({ opId: "gemini-hook:status" }, () => runtime.getGeminiHookStatus()),
  );
  handle("gemini-hook:test", async () =>
    withOperationPromise({ opId: "gemini-hook:test" }, () => runtime.testGeminiHook()),
  );
  handle("codex-hook:configure", async () =>
    withOperationPromise({ opId: "codex-hook:configure" }, () => runtime.configureCodexHook()),
  );
  handle("codex-hook:remove", async () =>
    withOperationPromise({ opId: "codex-hook:remove" }, () => runtime.removeCodexHook()),
  );
  handle("codex-hook:status", async () =>
    withOperationPromise({ opId: "codex-hook:status" }, () => runtime.getCodexHookStatus()),
  );
  handle("codex-hook:test", async () =>
    withOperationPromise({ opId: "codex-hook:test" }, () => runtime.testCodexHook()),
  );
  handle("copilot-hook:configure", async () =>
    withOperationPromise({ opId: "copilot-hook:configure" }, () => runtime.configureCopilotHook()),
  );
  handle("copilot-hook:remove", async () =>
    withOperationPromise({ opId: "copilot-hook:remove" }, () => runtime.removeCopilotHook()),
  );
  handle("copilot-hook:status", async () =>
    withOperationPromise({ opId: "copilot-hook:status" }, () => runtime.getCopilotHookStatus()),
  );
  handle("copilot-hook:test", async () =>
    withOperationPromise({ opId: "copilot-hook:test" }, () => runtime.testCopilotHook()),
  );
  handle("opencode-hook:configure", async () =>
    withOperationPromise({ opId: "opencode-hook:configure" }, () => runtime.configureOpencodeHook()),
  );
  handle("opencode-hook:remove", async () =>
    withOperationPromise({ opId: "opencode-hook:remove" }, () => runtime.removeOpencodeHook()),
  );
  handle("opencode-hook:status", async () =>
    withOperationPromise({ opId: "opencode-hook:status" }, () => runtime.getOpencodeHookStatus()),
  );
  handle("opencode-hook:test", async () =>
    withOperationPromise({ opId: "opencode-hook:test" }, () => runtime.testOpencodeHook()),
  );

  // --- Task runner ---
  handle("task:recheck-claude", async () =>
    withOperationPromise({ opId: "task:recheck-claude" }, () => runtime.recheckClaude()),
  );
  handle("task:check-providers", async () =>
    withOperationPromise({ opId: "task:check-providers" }, () => runtime.checkProviders()),
  );
  handle("task:check-git-repo", async (_event, cwd) =>
    withOperationPromise({ opId: "task:check-git-repo" }, () => runtime.checkIsGitRepo(String(cwd || ""))),
  );
  handle("automation:create", async (event, payload) => {
    const input = validateIpc(automationCreateSchema, payload, "automation:create");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.createAutomation(input, windowId);
  });
  handle("automation:update", async (event, payload) => {
    const input = validateIpc(automationUpdateSchema, payload, "automation:update");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.updateAutomation(input, windowId);
  });
  handle("automation:set-enabled", async (event, payload) => {
    const input = validateIpc(automationSetEnabledSchema, payload, "automation:set-enabled");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.setAutomationEnabled(input, windowId);
  });
  handle("automation:run-now", async (event, payload) => {
    const input = validateIpc(automationRunNowSchema, payload, "automation:run-now");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.runAutomationNow(input, windowId);
  });
  handle("automation:stop-run", async (event, payload) => {
    const input = validateIpc(automationRunRefSchema, payload, "automation:stop-run");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.stopAutomationRun(input, windowId);
  });
  handle("automation:runs", async (event, payload) => {
    const input = validateIpc(automationRunsSchema, payload, "automation:runs");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.listAutomationRuns(input, windowId);
  });
  handle("automation:delete-runs", async (event, payload) => {
    const input = validateIpc(automationDeleteRunsSchema, payload, "automation:delete-runs");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.deleteAutomationRuns(input, windowId);
  });
  handle("automation:run-result", async (event, payload) => {
    const input = validateIpc(automationRunRefSchema, payload, "automation:run-result");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.getAutomationRunResult(input, windowId);
  });
  handle("automation:set-paused", async (event, payload) => {
    const input = validateIpc(automationSetPausedSchema, payload, "automation:set-paused");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return runtime.setAutomationsPaused(input);
  });
  handle("task:create-workspace", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "task:create-workspace" }, () =>
      runtime.createTaskWorkspace(validateIpc(taskWorkspaceCreateSchema, payload, "task:create-workspace"), windowId),
    );
  });
  handle("task:start", async (event, payload) => {
    const p = validateIpc(taskWorkspaceActionSchema, payload, "task:start");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "task:start" }, () =>
      runtime.startTask(p.workspaceId, windowId),
    );
  });
  handle("task:stop", async (event, payload) => {
    const p = validateIpc(taskWorkspaceActionSchema, payload, "task:stop");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "task:stop" }, () =>
      runtime.stopTask(p.workspaceId, windowId),
    );
  });
  handle("task:pause", async (event, payload) => {
    const p = validateIpc(taskWorkspaceActionSchema, payload, "task:pause");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "task:pause" }, () =>
      runtime.pauseTask(p.workspaceId, windowId),
    );
  });
  handle("task:resume", async (event, payload) => {
    const p = validateIpc(taskWorkspaceActionSchema, payload, "task:resume");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "task:resume" }, () =>
      runtime.resumeTask(p.workspaceId, windowId),
    );
  });
  handle("task:reset", async (event, payload) => {
    const p = validateIpc(taskWorkspaceActionSchema, payload, "task:reset");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "task:reset" }, () =>
      runtime.resetTask(p.workspaceId, windowId),
    );
  });
  handle("task:reject-verdict", async (_event, payload) =>
    withOperationPromise({ opId: "task:reject-verdict" }, async () => {
      const parsed = validateIpc(taskRejectVerdictSchema, payload, "task:reject-verdict");
      return runtime.rejectTaskVerdict(parsed.workspaceId, parsed.feedback);
    }),
  );
  handle("task:resend-instruction", async (_event, payload) =>
    withOperationPromise({ opId: "task:resend-instruction" }, async () => {
      const parsed = validateIpc(taskResendInstructionSchema, payload, "task:resend-instruction");
      return runtime.resendTaskInstruction(parsed.workspaceId, parsed.role);
    }),
  );
  handle("task:update-description", async (event, payload) => {
    const p = validateIpc(taskUpdateDescriptionSchema, payload, "task:update-description");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "task:update-description" }, () =>
      runtime.updateTaskDescription(p.workspaceId, p.description, windowId),
    );
  });
  handle("task:update-settings", async (event, payload) => {
    const p = validateIpc(taskUpdateSettingsSchema, payload, "task:update-settings");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "task:update-settings" }, () =>
      runtime.updateTaskSettings(p.workspaceId, p, windowId),
    );
  });
  handle("task:status", async (_event, workspaceId) =>
    withOperationPromise({ workspaceId: String(workspaceId || ""), opId: "task:status" }, () =>
      runtime.getTaskStatus(workspaceId),
    ),
  );
  handle("task-recovery:resolve", async (event, payload) =>
    withOperationPromise({ opId: "task-recovery:resolve" }, async () => {
      const parsed = validateIpc(taskRecoveryResolveSchema, payload, "task-recovery:resolve");
      // The deciding WINDOW is the viewer: a successful Resume / Start fresh
      // is stamped as work in that window's own context, and the dialog can
      // triage candidates from more than one profile (V5 review, §"P1 —
      // recovery dialog obchází work stamp").
      const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
      return runtime.resolveTaskRecovery(parsed.decisions, windowId);
    }),
  );
  handle("task:create-companion", async (event, payload) => {
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ opId: "task:create-companion" }, () =>
      runtime.createCompanionTask(validateIpc(taskCompanionCreateSchema, payload, "task:create-companion"), windowId),
    );
  });
  handle("task:answer-companion", async (event, payload) => {
    const p = validateIpc(taskCompanionAnswerSchema, payload, "task:answer-companion");
    const windowId = getWindowIdByWebContentsId?.(event.sender.id) ?? "";
    return withOperationPromise({ workspaceId: p.workspaceId, opId: "task:answer-companion" }, () =>
      runtime.answerCompanionTask(p.workspaceId, p.questionIds, p.answer, windowId),
    );
  });
}
