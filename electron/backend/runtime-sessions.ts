import { randomUUID } from "node:crypto";
import { ReviewTrustWatcher } from "./review-folder-trust.js";
import { createRuntimeSandbox } from "./runtime-sandbox.js";
import { SANDBOX_DENIED_CHANNEL, SANDBOX_DENIED_SETTLED_CHANNEL } from "../shared/sandbox-events.js";
import { parseSessionId, createSessionId } from "./default-state.js";
import { createRuntimeCredentials } from "./runtime-credentials.js";
import type { AppState, WorkspaceState } from "../shared/types/state.js";
import { getProvider } from "./providers/provider-registry.js";
import { buildNotifyUrl } from "./notify-server.js";
import { isReviewProviderId, requireReviewProvider } from "../shared/review-providers.js";
import {
  reviewBridgeCliPath,
  githubMcpWorkspaceSupported,
  internalMcpWorkspaceSupported,
  jiraMcpWorkspaceSupported,
  type RuntimeDependencies,
} from "./runtime-context.js";
import path from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  getInternalMcpEligibility,
  INTERNAL_MCP_URL_ENV,
  INTERNAL_MCP_CAPABILITY_ENV,
  INTERNAL_MCP_TASKS_ENABLED_ENV,
  INTERNAL_MCP_JIRA_ENABLED_ENV,
  INTERNAL_MCP_GITHUB_ENABLED_ENV,
  INTERNAL_MCP_GITLAB_ENABLED_ENV,
} from "../shared/internal-mcp.js";
import {
  buildInternalMcpServerSpec,
  buildAgentSshMcpServerSpec,
  detectReviewAgentPanel,
  buildReviewAgentLaunch,
  buildAgentMcpLaunch,
} from "./review-bridge-agent-launch.js";
import { INTERNAL_MCP_GITEA_ENABLED_ENV } from "../shared/gitea-mcp.js";
import { getAgentSshMcpEligibility, SSH_MCP_URL_ENV, SSH_MCP_CAPABILITY_ENV } from "../shared/agent-ssh.js";
import { prePrSourceIdentityKey } from "../shared/review-source-identity.js";
import { REVIEW_GIT_URL_ENV, REVIEW_GIT_CAPABILITY_ENV } from "../shared/review-git-env.js";
import { existingReviewProjectSkillsDir } from "./review-project-skills.js";
import { insertCodexNoDaemon } from "./codex-no-daemon.js";
import { findWorkspace } from "./runtime-utils.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";
import { getLogger } from "./logger.js";

import type { createReviewGitService } from "./review-git/service.js";
import type { TerminalReplayStore } from "./terminal-replay-buffer.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeSessionsLate {
  readonly taskRunner: AgentTaskRunner;
  readonly deleteSessionSignal: (sessionId: string) => void;
  readonly reportAutomationError: (workspaceId: string, error: unknown) => void;
  readonly reviewGitService: ReturnType<typeof createReviewGitService>;
  readonly clearAlertSession: (sessionId: string, expectedAlertId?: string) => boolean;
  readonly clearProjectAlerts: (projectId: string, panelId?: string | null) => void;
  readonly resetSessionSignal: (sessionId: string) => void;
  readonly docker: Untyped;
  readonly git: Untyped;
}

export interface RuntimeSessionsCtx {
  late: RuntimeSessionsLate;
  shared: RuntimeSharedState;
  unregisterNotifyUrl: (sessionId: string) => void;
  discardPermissionOffers: (match: (record: { sessionId?: string }) => boolean, reason: string) => void;
  terminalReplay: TerminalReplayStore;
  broadcastState: () => void;
  userDataPath: string;
  reviewBridgeRoot: string;
  getState: () => AppState;
  store: Untyped;
  credentialStore: Untyped;
  getWindowProfileId: (windowId: string | undefined) => string | null;
  dependencies: RuntimeDependencies;
  SessionManagerImpl: new (...args: Untyped[]) => Untyped;
  sshManager: Untyped;
  notifySecret: string;
  registerNotifyUrl: (cwd: string, url: string) => void;
  reviewBridgeStore: Untyped;
  processInfo: {
    execPath: string;
    argv: string[];
    defaultApp: boolean;
    isElectron: boolean;
    commandLookup: Record<string, string>;
  };
  enableAgentSshMcp: boolean;
  codexNoDaemonFor: (command: unknown, sessionId: string) => boolean;
  execFileTextImpl: Untyped;
  clearActivityFade: (sessionId: string) => void;
  clearTerminalReplay: (sessionId: string) => void;
  getPayload: ReturnType<typeof createRuntimePayload>["getPayload"];
  refreshDocker: () => Promise<Untyped>;
  openLaunchPanel: (
    targetWorkspaceId: string,
    panelId: string,
    panelSpec: { title: string; command: string; launch: unknown; notFoundMessage: string },
  ) => Promise<ReturnType<ReturnType<typeof createRuntimePayload>["getPayload"]>>;
  refreshGit: (
    projectId?: string | null,
    options?: { useCache?: boolean; force?: boolean; rootPath?: string },
  ) => Promise<Untyped>;
}

export function createRuntimeSessions(ctx: RuntimeSessionsCtx) {
  const {
    late,
    shared,
    unregisterNotifyUrl,
    discardPermissionOffers,
    terminalReplay,
    broadcastState,
    userDataPath,
    reviewBridgeRoot,
    getState,
    store,
    credentialStore,
    getWindowProfileId,
    dependencies,
    SessionManagerImpl,
    sshManager,
    notifySecret,
    registerNotifyUrl,
    reviewBridgeStore,
    processInfo,
    enableAgentSshMcp,
    codexNoDaemonFor,
    execFileTextImpl,
    clearActivityFade,
    clearTerminalReplay,
    getPayload,
    refreshDocker,
    openLaunchPanel,
    refreshGit,
  } = ctx;
  function getSessionOwnershipToken(sessionId: string): string {
    let token = shared.sessionOwnershipTokens.get(sessionId);
    if (!token) {
      token = randomUUID();
      shared.sessionOwnershipTokens.set(sessionId, token);
    }
    return token;
  }
  /**
   * Everything that must happen when a session stops existing: its alert
   * signal goes, its ownership token goes, and — the part that used to be
   * missing — its notify URL leaves the registry. A stale URL would otherwise
   * survive until the whole app stopped, letting a hook re-create a signal for
   * a panel the user already closed.
   */
  function retireSession(sessionId: string): void {
    late.taskRunner.cancelPendingInput(sessionId);
    late.deleteSessionSignal(sessionId);
    shared.sessionOwnershipTokens.delete(sessionId);
    shared.sshMcpBroker?.revokeSession(sessionId);
    shared.internalMcpBroker?.revokeSession(sessionId);
    shared.reviewGitBroker?.revokeSession(sessionId);
    unregisterNotifyUrl(sessionId);
    // An offer this panel made is void the moment the panel stops existing.
    discardPermissionOffers((record) => record.sessionId === sessionId, "session-retired");
  }
  // An interactive review's agent asks to trust its fresh checkout before it reads the review prompt. Watched so the
  // question reaches the user (payload `reviewTrust`) and can be answered from the notification.
  const reviewTrust = new ReviewTrustWatcher({
    snapshot: (sessionId) => {
      const session = sessions.sessions.get(sessionId);
      if (!session || session.status !== "running") return null;
      return { data: terminalReplay.snapshot(sessionId).data, cols: session.cols, rows: session.rows };
    },
    write: (sessionId, data) => sessions.writeToSession(sessionId, data),
    changed: () => broadcastState(),
  });
  // Agent isolation: the sandbox service, the host gateway it reaches through, and their audit trail.
  const runtimeSandbox = createRuntimeSandbox({
    dataDir: userDataPath,
    auditDir: reviewBridgeRoot,
    getState: () => getState(),
    mutate: (fn) => store.mutate(fn),
    credentialStore,
    getWindowProfileId,
    emit: (channel, payload) => {
      shared.events.emit(channel, payload);
      if (channel !== SANDBOX_DENIED_CHANNEL && channel !== SANDBOX_DENIED_SETTLED_CHANNEL) return;
      const request = payload as { id?: unknown; sessionId?: unknown };
      if (typeof request.id !== "string" || typeof request.sessionId !== "string") return;
      const sessionId = request.sessionId;
      const workspaceId = parseSessionId(sessionId)?.workspaceId;
      const state = getState();
      const sessionWorkspace = state.workspaces.find((item) => item.id === workspaceId);
      const taskId =
        sessionWorkspace?.kind === "task" &&
        state.workspaces.some(
          (item) => item.id === sessionWorkspace.task?.parentWorkspaceId && item.kind === "automation",
        )
          ? sessionWorkspace.id
          : null;
      const automationSession =
        shared.automationRunner?.ownsSession(sessionId) || sessionWorkspace?.kind === "automation" || Boolean(taskId);
      const setWaiting = (open: boolean) =>
        taskId
          ? shared.automationRunner?.onTaskSandboxDialog(taskId, sessionId, open)
          : shared.automationRunner?.setDialog(sessionId, open, "sandbox");
      if (channel === SANDBOX_DENIED_CHANNEL && automationSession) {
        const pending = shared.automationSandboxRequests.get(sessionId) || new Set<string>();
        pending.add(request.id);
        shared.automationSandboxRequests.set(sessionId, pending);
        void setWaiting(true)?.catch((error) => late.reportAutomationError(sessionId, error));
      } else if (channel === SANDBOX_DENIED_SETTLED_CHANNEL) {
        const pending = shared.automationSandboxRequests.get(sessionId);
        if (!pending?.delete(request.id) || pending.size) return;
        shared.automationSandboxRequests.delete(sessionId);
        void setWaiting(false)?.catch((error) => late.reportAutomationError(sessionId, error));
      }
    },
    broadcastState: () => broadcastState(),
    ...(dependencies.sandbox || {}),
  });
  const runtimeCredentials = createRuntimeCredentials({
    getState: () => getState(),
    credentialStore,
    broadcastState: () => broadcastState(),
  });
  const sessions = new SessionManagerImpl({
    sandbox: runtimeSandbox.hooks,
    sshManager,
    spawnPty: dependencies.sshTestPtySpawn,
    dataDir: userDataPath,
    isBracketedPasteEnabled: (sessionId: string) => terminalReplay.isBracketedPasteEnabled(sessionId),
    getSessionEnv: ({
      state,
      workspace,
      sessionId,
    }: {
      state?: AppState | null;
      workspace: WorkspaceState | null | undefined;
      sessionId: string | null | undefined;
    }) => {
      const env: Record<string, string> = {};

      // Programs that match their palette to the terminal background (Claude Code's
      // "auto" theme, vim) read this. They would ask with an OSC 11 query, but ConPTY
      // never forwards it, so on Windows this is the only answer they get. "system" is
      // resolved in the renderer, so it is left unset here.
      const theme = state?.settings?.theme;
      if (theme === "light") env.COLORFGBG = "0;15";
      else if (theme === "dark") env.COLORFGBG = "15;0";

      // Set provider-specific environment variables for task workspace sessions.
      // CLAUDE_CODE_DISABLE_BACKGROUND_TASKS is Claude-specific — only inject it
      // for Claude provider sessions, not Codex or Gemini.
      if (workspace?.kind === "task" && workspace.task) {
        const panelId = sessionId ? sessionId.split(":").pop() : "";
        const isWorker = panelId === workspace.task.workerPanelId;
        const providerConfig = isWorker
          ? workspace.task.workerProviderConfig || { providerId: "claude" }
          : workspace.task.judgeProviderConfig || { providerId: "claude" };
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const provider = getProvider(providerConfig.providerId as any);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          Object.assign(env, provider.getEnvironment(providerConfig as any));
        } catch {
          // Unknown provider — fall back to Claude defaults for backward compat
          env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
        }
      }

      // Every HTTP hook request proves the owning session with this token.
      if (sessionId) {
        env.STRIDETERM_SESSION_TOKEN = getSessionOwnershipToken(sessionId);
        env.STRIDETERM_SESSION_ID = sessionId;
      }

      // The env URL is a snapshot for direct clients; the registry tracks the
      // current listener URL for generated hooks and listener restarts.
      if (shared.notifyServerHandle?.port && sessionId) {
        const notifyUrl = buildNotifyUrl(shared.notifyServerHandle.port, sessionId, notifySecret);
        env.STRIDETERM_NOTIFY_URL = notifyUrl;
        log.debug("injected STRIDETERM_NOTIFY_URL", { sessionId, port: shared.notifyServerHandle.port });
        if (workspace?.cwd) {
          registerNotifyUrl(workspace.cwd, notifyUrl);
        }
      } else if (sessionId) {
        // Not a dead end: refreshNotifyUrls() registers this session the
        // moment the server starts, and the hook resolves it from there.
        log.debug("STRIDETERM_NOTIFY_URL not injected (notify server not running)", { sessionId });
      }

      if (!isReviewProviderId(workspace?.review?.provider) || !workspace?.review?.prKey) {
        return env;
      }

      const context = reviewBridgeStore.getPullRequestContext?.(workspace.review!.prKey!);
      if (!context) {
        return env;
      }

      return {
        ...env,
        // An unknown provider is an error, never Azure: a stored context names its own, else the workspace's.
        STRIDETERM_REVIEW_PROVIDER: requireReviewProvider(context.provider || workspace.review!.provider).id,
        STRIDETERM_REVIEW_PR_KEY: context.prKey,
        STRIDETERM_REVIEW_ROOT: context.rootPath,
        STRIDETERM_REVIEW_DB: context.databasePath,
        STRIDETERM_REVIEW_STORE_DIR: context.exportDir,
        STRIDETERM_REVIEW_EXPORT_DIR: context.exportDir,
        STRIDETERM_REVIEW_BRIEF_MD: context.briefMarkdownPath,
        STRIDETERM_REVIEW_BRIEF_JSON: context.briefJsonPath,
        STRIDETERM_REVIEW_CLI: reviewBridgeCliPath,
        STRIDETERM_REVIEW_WORKSPACE_ID: workspace.id,
      };
    },
    getSessionLaunch: ({
      workspace,
      panel,
      sessionId,
    }: {
      workspace: WorkspaceState | null | undefined;
      panel: unknown;
      sessionId: string;
    }) => {
      const panelState = panel as import("../shared/types/state.js").PanelState;
      // Gemini CLI takes its MCP servers from a settings file named by an environment variable: one per session,
      // rewritten at every launch. It names variables, never values.
      const geminiSettingsPath = path.join(
        userDataPath,
        "gemini-mcp",
        `${Buffer.from(sessionId).toString("base64url")}.json`,
      );
      const writeLaunchFiles = <T extends { files?: Array<{ path: string; content: string }> }>(launch: T): T => {
        for (const file of launch.files ?? []) {
          mkdirSync(path.dirname(file.path), { recursive: true });
          writeFileSync(file.path, file.content, "utf8");
        }
        return launch;
      };
      // A sandboxed tab starts its MCP bridges inside the sandbox: plain node, the bridge entry as the sandbox sees it.
      const sessionProcessInfo = runtimeSandbox.processInfoFor(sessionId, processInfo);
      const pendingReview = shared.pendingPullRequestReviewLaunch.get(sessionId);
      const pendingPrompt = pendingReview ? undefined : shared.pendingAgentInitialPrompt.get(sessionId);
      const promptProcessInfo = pendingPrompt
        ? {
            ...sessionProcessInfo,
            commandLookup: {
              ...(sessionProcessInfo.commandLookup || {}),
              [pendingPrompt.agentName]: pendingPrompt.executable,
            },
          }
        : sessionProcessInfo;
      shared.sshMcpBroker?.revokeSession(sessionId);
      shared.internalMcpBroker?.revokeSession(sessionId);
      // Workspace-wide feature opt-ins: each agent tab receives only the selected tool family.
      let internalMcpSpec;
      let internalMcpEnv: Record<string, string> | undefined;
      if (
        shared.internalMcpBroker &&
        !pendingReview &&
        ((workspace?.giteaMcpEnabled === true && githubMcpWorkspaceSupported(workspace)) ||
          (workspace?.internalMcpEnabled === true && internalMcpWorkspaceSupported(workspace)) ||
          (workspace?.jiraMcpEnabled === true && jiraMcpWorkspaceSupported(workspace)) ||
          (workspace?.githubMcpEnabled === true && githubMcpWorkspaceSupported(workspace)) ||
          (workspace?.gitlabMcpEnabled === true && jiraMcpWorkspaceSupported(workspace))) &&
        !panelState.launch &&
        getInternalMcpEligibility(panelState.command).supported
      ) {
        internalMcpSpec = buildInternalMcpServerSpec(sessionProcessInfo);
        const grant = shared.internalMcpBroker.mintGrant({
          sessionId,
          profileId: String(workspace.profileId || "default"),
          workspaceId: workspace.id,
          panelId: panelState.id,
          command: panelState.command,
          tasksEnabled: workspace.internalMcpEnabled === true,
          jiraEnabled: workspace.jiraMcpEnabled === true,
          githubEnabled: workspace.githubMcpEnabled === true,
          gitlabEnabled: workspace.gitlabMcpEnabled === true,
          giteaEnabled: workspace.giteaMcpEnabled === true,
        });
        internalMcpEnv = {
          [INTERNAL_MCP_URL_ENV]: grant.url,
          [INTERNAL_MCP_CAPABILITY_ENV]: grant.capability,
          [INTERNAL_MCP_TASKS_ENABLED_ENV]: workspace.internalMcpEnabled === true ? "1" : "0",
          [INTERNAL_MCP_JIRA_ENABLED_ENV]: workspace.jiraMcpEnabled === true ? "1" : "0",
          [INTERNAL_MCP_GITHUB_ENABLED_ENV]: workspace.githubMcpEnabled === true ? "1" : "0",
          [INTERNAL_MCP_GITLAB_ENABLED_ENV]: workspace.gitlabMcpEnabled === true ? "1" : "0",
          [INTERNAL_MCP_GITEA_ENABLED_ENV]: workspace.giteaMcpEnabled === true ? "1" : "0",
        };
      }
      shared.reviewGitBroker?.revokeSession(sessionId);
      const panelSshMcpOptIn = panelState.sshMcpEnabled === true && !pendingReview;
      const workspaceSshMcpOptIn = workspace?.sshMcpEnabled === true && !pendingReview;
      let sshMcpSpec;
      let sshMcpEnv: Record<string, string> | undefined;
      if (panelSshMcpOptIn || workspaceSshMcpOptIn) {
        const eligibility = getAgentSshMcpEligibility(panelState.command);
        const eligible = enableAgentSshMcp && eligibility.supported && !panelState.launch;
        // The tab's own tick fails visibly. The workspace-wide one works like the internal MCP and
        // simply skips a tab that is not a plain Claude Code / Codex launch.
        if (!eligible && panelSshMcpOptIn) {
          throw new Error(
            eligibility.reason ||
              "Built-in SSH tools are available only for local Claude Code or Codex tabs without a custom launcher.",
          );
        }
        if (eligible) {
          const profileId = String(workspace?.profileId || "default");
          const profileExists = getState().profiles.some((profile) => profile.id === profileId);
          if (!workspace || !profileExists) throw new Error("The tab profile is no longer available for SSH tools.");
          sshMcpSpec = buildAgentSshMcpServerSpec(sessionProcessInfo);
          const grant = shared.sshMcpBroker!.mintGrant({
            sessionId,
            profileId,
            workspaceId: workspace.id,
            panelId: panelState.id,
            command: panelState.command,
          });
          sshMcpEnv = { [SSH_MCP_URL_ENV]: grant.url, [SSH_MCP_CAPABILITY_ENV]: grant.capability };
        }
      }

      // --- Review workspace: inject MCP bridge ---
      let reviewLaunch = null;
      let reviewGitEnv: Record<string, string> | undefined;
      if (isReviewProviderId(workspace?.review?.provider)) {
        const storedContext = workspace!.review!.prKey
          ? reviewBridgeStore.getPullRequestContext?.(workspace!.review!.prKey)
          : null;
        const context =
          pendingReview?.context ||
          storedContext ||
          (() => {
            const rootPath = reviewBridgeStore.getRootPath?.() || "";
            return rootPath ? { rootPath, workspaceId: workspace!.id, prKey: "" } : null;
          })();
        if (context) {
          // The agent's Git tools talk to a runtime-owned broker through a
          // short-lived capability scoped to this profile, workspace, PR, source
          // identity and tab. Never the remote master token, never a provider PAT.
          const reviewAgent = detectReviewAgentPanel(panelState);
          const reviewPrKey = workspace!.review!.prKey;
          // A quickfix branch without a PR gets the same tools, bound to its recorded connection,
          // repository and branch instead of a PR; one without a recorded branch gets none.
          const prePrIdentity = reviewPrKey ? "" : prePrSourceIdentityKey(workspace);
          if (!pendingReview && shared.reviewGitBroker && reviewAgent && (reviewPrKey || prePrIdentity)) {
            const grant = shared.reviewGitBroker.mintGrant({
              sessionId,
              profileId: String(workspace!.profileId || "default"),
              workspaceId: workspace!.id,
              panelId: panelState.id,
              prKey: reviewPrKey,
              identityKey: late.reviewGitService.identityKeyFor(workspace as WorkspaceState),
              agent: reviewAgent,
              command: panelState.command,
            });
            reviewGitEnv = { [REVIEW_GIT_URL_ENV]: grant.url, [REVIEW_GIT_CAPABILITY_ENV]: grant.capability };
          }
          if (pendingReview) shared.pendingPullRequestReviewLaunch.delete(sessionId);
          const launchProcessInfo = pendingReview
            ? {
                ...sessionProcessInfo,
                commandLookup: {
                  ...(sessionProcessInfo.commandLookup || {}),
                  [pendingReview.agentName]: pendingReview.executable,
                },
              }
            : promptProcessInfo;
          // A worktree promoted to a review workspace may still hold a first message that points to a file.
          if (!pendingReview) pendingPrompt?.prepare?.();
          reviewLaunch = buildReviewAgentLaunch({
            workspace: workspace as WorkspaceState,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            panel: panel as any,
            context,
            processInfo: launchProcessInfo,
            sshMcp: pendingReview ? undefined : sshMcpSpec,
            internalMcp: pendingReview ? undefined : internalMcpSpec,
            internalMcpEnv: pendingReview ? undefined : internalMcpEnv,
            reviewGitEnv: pendingReview ? undefined : reviewGitEnv,
            codexNoDaemon: !panelState.launch && codexNoDaemonFor(panelState.command, sessionId),
            geminiSettingsPath,
            ...(() => {
              const projectSkillsDir = existingReviewProjectSkillsDir(userDataPath, workspace!.id);
              return projectSkillsDir ? { projectSkillsDir } : {};
            })(),
            ...(pendingReview
              ? {
                  initialPrompt: pendingReview.prompt,
                  draftOnlyReview: true,
                  interactiveReview: pendingReview.interactive,
                }
              : pendingPrompt
                ? { initialPrompt: pendingPrompt.prompt, ...(pendingPrompt.unattended ? { unattendedRun: true } : {}) }
                : {}),
          });
          if (reviewLaunch && pendingPrompt) shared.pendingAgentInitialPrompt.delete(sessionId);
        }
      }

      if (reviewLaunch) {
        writeLaunchFiles(reviewLaunch);
        const launchEnv = pendingReview
          ? {}
          : { ...(sshMcpEnv || {}), ...(reviewGitEnv || {}), ...(internalMcpEnv || {}) };
        return {
          ...reviewLaunch,
          ...(Object.keys(launchEnv).length ? { env: { ...(reviewLaunch.env || {}), ...launchEnv } } : {}),
          ...(pendingPrompt && !pendingReview ? { privateArgs: true } : {}),
        };
      }
      if (sshMcpSpec || internalMcpSpec || (pendingPrompt && !panelState.launch)) {
        pendingPrompt?.prepare?.();
        const launch = buildAgentMcpLaunch({
          workspace: workspace || undefined,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          panel: panel as any,
          processInfo: promptProcessInfo,
          sshMcp: sshMcpSpec,
          internalMcp: internalMcpSpec,
          internalMcpEnv,
          codexNoDaemon: codexNoDaemonFor(panelState.command, sessionId),
          geminiSettingsPath,
          ...(pendingPrompt
            ? { initialPrompt: pendingPrompt.prompt, ...(pendingPrompt.unattended ? { unattendedRun: true } : {}) }
            : {}),
        });
        if (!launch)
          throw new Error(
            sshMcpSpec || internalMcpSpec
              ? "MCP tools could not be enabled for this tab's agent command."
              : "This tab's agent command could not be started with its first message.",
          );
        if (pendingPrompt) shared.pendingAgentInitialPrompt.delete(sessionId);
        writeLaunchFiles(launch);
        return {
          ...launch,
          env: { ...(launch.env || {}), ...sshMcpEnv, ...internalMcpEnv },
          ...(pendingPrompt ? { privateArgs: true } : {}),
        };
      }
      if (!panelState.launch && codexNoDaemonFor(panelState.command, sessionId)) {
        return { command: insertCodexNoDaemon(panelState.command) };
      }
      return null;
    },
  });
  shared.sessionsForSshMcp = sessions;
  // sessions.ensureSession(...) is fire-and-forget at several call sites
  // (activating a session/workspace, opening a lazydocker/lazygit/docker-shell
  // panel). A rejection there — bad SSH args, a launch callback throwing —
  // otherwise only reaches the global unhandled-rejection handler with no
  // sessionId context, and the affected panel silently shows "0 running"
  // with no diagnostic trail. Mirrors the pattern already used by
  // ensureVisibleSession in runtime-attention.ts.
  function ensureSessionSafe(sessionId: string): void {
    sessions.ensureSession(getState(), sessionId).catch((err: unknown) => {
      log.error("ensureSession failed", { sessionId, err: (err as Error)?.message || String(err) });
    });
  }
  async function recheckClaudeAvailability() {
    try {
      await execFileTextImpl("claude", ["--version"], { timeout: 5000 });
      shared.claudeAvailableCache = true;
    } catch {
      try {
        const which = process.platform === "win32" ? "where" : "which";
        await execFileTextImpl(which, ["claude"], { timeout: 5000 });
        shared.claudeAvailableCache = true;
      } catch {
        shared.claudeAvailableCache = false;
      }
    }
    if (shared.claudeAvailableCache) {
      await store.mutate((draft: AppState) => {
        draft.settings = draft.settings || {};
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (draft.settings as any).claudeAvailable = true;
      });
    }
    log.info("recheckClaudeAvailability", { available: shared.claudeAvailableCache });
    return shared.claudeAvailableCache;
  }

  function startClaudeAvailabilityCheck(): void {
    // --- Claude CLI availability (persisted; only re-checked when not yet found) ---
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    shared.claudeAvailableCache = (getState().settings as any)?.claudeAvailable === true;
    if (!shared.claudeAvailableCache) {
      void recheckClaudeAvailability().catch((err) => {
        log.warn("recheckClaudeAvailability (bootstrap) failed", { err: (err as Error)?.message });
      });
    }
  }

  return {
    runtimeSandbox,
    sessions,
    reviewTrust,
    retireSession,
    recheckClaudeAvailability,
    ensureSessionSafe,
    runtimeCredentials,
    startClaudeAvailabilityCheck,
    api: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      closeSession(sessionId: any) {
        late.clearAlertSession(sessionId);
        clearActivityFade(sessionId);
        retireSession(String(sessionId || ""));
        // "Disconnect SSH" keeps the panel in state — only the process/connection
        // goes away — so CLEAR the replay (drop the dead generation's screen) but
        // KEEP the sequence counter. destroyTerminalReplay would reset seq to 0,
        // and a renderer/remote client still holding the pre-disconnect throughSeq
        // would then drop every reconnect frame (seq restarts low) as a duplicate.
        // The counter is dropped only when the panel is actually removed
        // (terminal:removed → destroyTerminalReplay). Clear BEFORE removeSession so
        // the "── Disconnected by user" banner it emits lands in the (kept) replay
        // instead of re-creating a just-destroyed entry.
        clearTerminalReplay(String(sessionId || ""));
        sessions.removeSession(sessionId);
        broadcastState();
        return getPayload();
      },
      /** Test hook: the per-PTY ownership token a hook has to echo back. */
      _sessionOwnershipTokenForTest(sessionId: string) {
        return getSessionOwnershipToken(sessionId);
      },
      async restartSession(
        sessionId: string,
        options: { sshPasswordSignIn?: boolean; agentSignIn?: boolean; mobileProfileId?: string } = {},
      ) {
        const descriptor = parseSessionId(sessionId);
        // Recheck the live panel before clearing input, replay or grants. A phone
        // has its own selection and must not activate this tab on the desktop.
        if (options.mobileProfileId !== undefined) {
          const workspace = descriptor && getState().workspaces.find((ws) => ws.id === descriptor.workspaceId);
          if (
            !workspace ||
            (workspace.profileId || "default") !== options.mobileProfileId ||
            !workspace.panels.some((panel) => panel.id === descriptor.panelId)
          ) {
            throw new Error("Target session is not available in this profile");
          }
        }
        late.taskRunner.cancelPendingInput(String(sessionId || ""));
        clearTerminalReplay(String(sessionId || ""));
        shared.sshMcpBroker?.revokeSession(String(sessionId || ""));
        shared.internalMcpBroker?.revokeSession(String(sessionId || ""));
        if (options.mobileProfileId === undefined && descriptor) {
          await store.mutate((draft: AppState) => {
            const workspace = findWorkspace(draft, descriptor.workspaceId);
            if (!workspace) return;
            draft.activeWorkspaceId = descriptor.workspaceId;
            workspace.activePanelId = descriptor.panelId;
          });
        }

        const restarted = await sessions.restartSession(getState, sessionId, {
          sshPasswordSignIn: options?.sshPasswordSignIn === true,
          agentSignIn: options?.agentSignIn === true,
        });
        // The tab shows why; the caller's toast needs the failure too.
        if (options?.agentSignIn === true && !restarted)
          throw new Error("The Claude sign-in did not start. The tab shows why.");
        if (descriptor) {
          late.clearProjectAlerts(descriptor.workspaceId, descriptor.panelId);
        }
        late.resetSessionSignal(sessionId);
        broadcastState();
        return getPayload();
      },
      async openDockerSession({
        workspaceId,
        projectId,
        containerId,
        mode,
        backendId,
        contextName,
      }: {
        workspaceId?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: IPC payload, typed migration pending
        projectId: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: IPC payload, typed migration pending
        containerId: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: IPC payload, typed migration pending
        mode: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: IPC payload, typed migration pending
        backendId?: string;
        contextName?: string;
      }) {
        const targetWorkspaceId = workspaceId || projectId;
        await refreshDocker();
        const container = late.docker.findContainer(containerId);
        if (!container) {
          throw new Error("Docker container not found.");
        }

        const launch =
          mode === "logs"
            ? late.docker.createLogsLaunch(containerId, backendId, contextName)
            : late.docker.createShellLaunch(containerId, backendId, contextName);
        if (!launch) {
          throw new Error("Docker backend is not available.");
        }

        const panelId = `${mode}-${containerId}`;
        const title = mode === "logs" ? `${container.Names} logs` : `${container.Names} shell`;
        const command = mode === "logs" ? `docker logs -f ${container.Names}` : `docker exec -it ${container.Names} sh`;

        return openLaunchPanel(targetWorkspaceId, panelId, {
          title,
          command,
          launch,
          notFoundMessage: "Docker workspace not found.",
        });
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async openLazydockerSession({ workspaceId, projectId }: { workspaceId?: any; projectId: any }) {
        const targetWorkspaceId = workspaceId || projectId;
        await refreshDocker();
        const launch = late.docker.createLazydockerLaunch();
        if (!launch) {
          throw new Error("Lazydocker is not available in the active Docker environment.");
        }

        return openLaunchPanel(targetWorkspaceId, "lazydocker", {
          title: "Lazydocker",
          command: "lazydocker",
          launch,
          notFoundMessage: "Docker workspace not found.",
        });
      },
      async openLazygitSession({
        workspaceId,
        projectId,
        rootPath,
      }: {
        workspaceId?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: IPC payload, typed migration pending
        projectId: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: IPC payload, typed migration pending
        rootPath: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- MIGRATION-EXEMPT: IPC payload, typed migration pending
      }) {
        const targetWorkspaceId = workspaceId || projectId;
        await refreshGit(targetWorkspaceId);
        const launch = late.git.createLazygitLaunch(targetWorkspaceId, rootPath || null);
        if (!launch) {
          throw new Error("Lazygit is not available for this workspace.");
        }

        return openLaunchPanel(targetWorkspaceId, "lazygit", {
          title: "Lazygit",
          command: "lazygit",
          launch,
          notFoundMessage: "Workspace not found.",
        });
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getSessionId(workspaceId: any, panelId: any) {
        return createSessionId(workspaceId, panelId);
      },
    },
  };
}
