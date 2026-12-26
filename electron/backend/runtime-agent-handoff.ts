import { createAgentHandoffs, type HandoffTab } from "./agent-handoff.js";
import type { AgentCliProvider } from "../shared/agent-ssh.js";
import type { AgentHandoffNewTab } from "../shared/agent-handoff.js";
import { agentCommandWithModel } from "../shared/jira-development.js";
import { getProvider } from "./providers/provider-registry.js";
import { isAgentSessionId, agentResumeCommand } from "../shared/agent-conversations.js";
import { renderAutomationTerminalOutput } from "./automations/automation-terminal-output.js";
import { handoffGit } from "./agent-handoff-files.js";
import type { LivePromptFacts, createAgentLivePrompts } from "./agent-live-prompt.js";
import { parseSessionId, createSessionId } from "./default-state.js";
import { shellInForeground } from "./session-manager.js";
import { findCompanionPrimaryHost } from "../shared/companion-primary.js";
import { ClientRequestError } from "./shared/client-request-error.js";
import { randomUUID } from "node:crypto";
import type { AppState } from "../shared/types/state.js";
import type { createRuntimeModules } from "./runtime-modules.js";
import type { createOperationRegistry } from "./operation-registry.js";
import type { createRuntimeAttentionManager } from "./runtime-attention.js";
import type { createRuntimeSessions } from "./runtime-sessions.js";
import type { createRuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimeTerminalIo } from "./runtime-terminal-io.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this point; each is read where the moved code reads it. */
export interface RuntimeAgentHandoffLate {
  readonly getWindowProfileId: ReturnType<typeof createRuntimeModules>["getWindowProfileId"];
  readonly agentLivePrompts: ReturnType<typeof createAgentLivePrompts>;
  readonly operations: ReturnType<typeof createOperationRegistry>;
  readonly selectInstalledAgentTemplate: ReturnType<typeof createRuntimeModules>["selectInstalledAgentTemplate"];
  readonly sessionSignals: ReturnType<typeof createRuntimeAttentionManager>["sessionSignals"];
  readonly shellMarkTails: Map<string, string>;
  readonly projectAlerts: ReturnType<typeof createRuntimeAttentionManager>["projectAlerts"];
  readonly syncSessionSignalsWithState: ReturnType<typeof createRuntimeAttentionManager>["syncSessionSignalsWithState"];
}

export interface RuntimeAgentHandoffCtx {
  late: RuntimeAgentHandoffLate;
  getState: () => AppState;
  sessions: ReturnType<typeof createRuntimeSessions>["sessions"];
  shared: ReturnType<typeof createRuntimeSharedState>;
  terminalReplay: ReturnType<typeof createRuntimeTerminalIo>["terminalReplay"];
  store: Untyped;
  broadcastState: ReturnType<typeof createRuntimePayload>["broadcastState"];
}

/** Agent handoff: what a panel's agent is told about its prompts, and the tab a handoff starts. */
export function createRuntimeAgentHandoff(ctx: RuntimeAgentHandoffCtx) {
  const { late, getState, sessions, shared, terminalReplay, store, broadcastState } = ctx;
  function createHandoffs() {
    return createAgentHandoffs({
      getState: () => getState(),
      isRunning: (sessionId) => sessions.sessions.get(sessionId)?.status === "running",
      viewerProfileId: (windowId) => (windowId ? late.getWindowProfileId(windowId) : undefined),
      livePrompts: late.agentLivePrompts,
      facts: (sessionId) => agentPromptFacts(sessionId),
      operations: late.operations,
      installedProviders: async () => {
        const providers: AgentCliProvider[] = ["claude", "codex", "copilot", "opencode", "gemini"];
        const found = await Promise.all(
          providers.map((provider) => late.selectInstalledAgentTemplate(getState(), provider)),
        );
        return providers.filter((_, index) => found[index]);
      },
      strategy: (id) => {
        const provider = getProvider(id);
        return {
          style: provider.promptInjectionStyle,
          typingGapMs: provider.promptTypingGapMs,
          submitDelayMs: provider.promptSubmitDelayMs,
        };
      },
      reportsTurns: (id) => getProvider(id).reportsTurns,
      describe: async (tab) => {
        const topic = late.sessionSignals.get(tab.sessionId)?.agentTopic?.text;
        const conversation = shared.liveConversations.get(tab.sessionId);
        // The plain command would look for the conversation under the default account.
        const resumable =
          !tab.ownAccount && (tab.provider === "claude" || tab.provider === "codex" || tab.provider === "gemini");
        return {
          ...(topic ? { topic } : {}),
          ...(resumable && isAgentSessionId(conversation)
            ? { resumeCommand: agentResumeCommand({ provider: tab.provider as never, sessionId: conversation }) }
            : {}),
          terminal: await renderAutomationTerminalOutput(
            terminalReplay.snapshot(tab.sessionId).data,
            sessions.sessions.get(tab.sessionId),
          ),
        };
      },
      git: (cwd) => handoffGit(cwd),
      startNewTab: startHandoffAgent,
      paste: (sessionId, text) =>
        sessions.writeToSession(
          sessionId,
          terminalReplay.isBracketedPasteEnabled(sessionId) ? `\x1b[200~${text}\x1b[201~` : text,
        ),
      log,
    });
  }

  function trackShellMarks(sessionId: string, data: string): void {
    const text = (late.shellMarkTails.get(sessionId) || "") + data;
    const started = text.lastIndexOf("\x1b]133;C");
    const finished = text.lastIndexOf("\x1b]133;D");
    if (started !== finished) late.agentLivePrompts.onShellMark(sessionId, finished > started);
    // One character short of a mark, so that none is seen twice.
    late.shellMarkTails.set(sessionId, text.slice(-6));
  }

  function agentPromptFacts(sessionId: string): LivePromptFacts | null {
    const session = sessions.sessions.get(sessionId);
    const descriptor = parseSessionId(sessionId);
    if (!session || !descriptor) return null;
    const { workspaceId, panelId } = descriptor;
    const signal = late.sessionSignals.get(sessionId);
    const alert = late.projectAlerts.get(workspaceId)?.alerts?.find((item) => item.panelId === panelId);
    const pty = "processHandle" in session ? session.processHandle : null;
    return {
      process: pty || session,
      running: session.status === "running",
      hookCapable: signal?.completionHookCapable === true,
      conversation: shared.liveConversations.has(sessionId),
      turnActive: signal?.turnActive === true,
      activeSubagents: Number(signal?.activeSubagents || 0),
      dialogShown: Boolean(signal?.permissionPrompt || signal?.elicitation || alert?.kind === "question"),
      dialogOpen: Boolean(
        signal?.permissionPrompt ||
        signal?.elicitation ||
        signal?.pendingPermissions?.length ||
        alert?.kind === "question" ||
        (alert?.kind === "waiting" && alert.urgency === "urgent"),
      ),
      shellHosted: Boolean("commandTypedIntoShell" in session && session.commandTypedIntoShell),
      shellForeground: shellInForeground(pty),
      otherWriter: Boolean(findCompanionPrimaryHost(getState().workspaces, undefined, workspaceId, panelId)),
    };
  }

  /** The new agent of a handoff: a tab next to the source, in the same folder, with a fixed first prompt. */
  async function startHandoffAgent(
    source: HandoffTab,
    { provider, model, effort }: AgentHandoffNewTab,
    prompt: string,
  ): Promise<string> {
    const selected = await late.selectInstalledAgentTemplate(getState(), provider);
    if (!selected) throw new ClientRequestError(`The ${provider} tab template or executable is unavailable.`);
    const command = agentCommandWithModel(selected.template.command, provider, { model, effort });
    if (!command) throw new ClientRequestError(`The ${provider} tab command could not take the chosen model.`);
    const panelId = `panel-${randomUUID()}`;
    const sessionId = createSessionId(source.workspaceId, panelId);
    await store.mutate((draft: AppState) => {
      const workspace = draft.workspaces.find(
        (item) => item.id === source.workspaceId && (item.profileId || "default") === source.profileId,
      );
      if (!workspace) throw new ClientRequestError("The workspace is gone.");
      workspace.panels.push({
        id: panelId,
        title: selected.template.title,
        command,
        startup: "manual",
        cwd: source.root,
      });
      workspace.activePanelId = panelId;
      workspace.activeViewId = sessionId;
    });
    const pending = { prompt, agentName: selected.parsed.provider, executable: selected.parsed.executable };
    shared.pendingAgentInitialPrompt.set(sessionId, pending);
    try {
      sessions.syncWithState(getState());
      late.syncSessionSignalsWithState();
      broadcastState();
      const session = await sessions.restartSession(getState, sessionId);
      if (session?.status !== "running") throw new ClientRequestError(`The ${provider} session did not start.`);
    } finally {
      if (shared.pendingAgentInitialPrompt.get(sessionId) === pending)
        shared.pendingAgentInitialPrompt.delete(sessionId);
    }
    return sessionId;
  }

  return {
    agentPromptFacts,
    trackShellMarks,
    createHandoffs,
  };
}
