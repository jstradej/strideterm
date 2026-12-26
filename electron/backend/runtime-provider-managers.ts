import { AutomationEventBus, AutomationCheckTracker } from "./automations/automation-event-bus.js";
import type { AppState, GitLabConnectionCapabilities, WorkspaceState } from "../shared/types/state.js";
import {
  type ReviewProviderId,
  REVIEW_PROVIDERS,
  requireReviewProvider,
  REVIEW_PROVIDER_IDS,
  isReviewProviderId,
} from "../shared/review-providers.js";
import { type AutomationPrReference, automationPrTerminalEvent } from "./automations/automation-pr-closure.js";
import {
  matchesAutomationEvent,
  matchesAutomationRepository,
  matchesAutomationRole,
} from "./automations/automation-event-router.js";
import type { AutomationEvent } from "../shared/automation-events.js";
import path from "node:path";
import { createGitHubAuditLogStore } from "./github-audit-log-store.js";
import { createGitLabAuditLogStore } from "./gitlab-audit-log-store.js";
import { createGiteaAuditLogStore } from "./gitea-audit-log-store.js";
import { GiteaManager } from "./gitea-manager.js";
import { createReviewMetadataStore } from "./review-metadata-store.js";
import { filterConnectionsByOpenProfiles } from "./shared/runtime-provider-guards.js";
import { buildMcpServerSpec } from "./review-bridge-agent-launch.js";
import { reviewBridgeCliPath, type RuntimeDependencies } from "./runtime-context.js";
import { randomUUID } from "node:crypto";
import { APP_CONFIG } from "../../config/app-config.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { createAzureAuditLogStore } from "./azure-audit-log-store.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeProviderManagersLate {
  readonly refreshAzure: () => Promise<unknown>;
  readonly refreshGitHub: () => Promise<unknown>;
  readonly refreshGitLab: () => Promise<unknown>;
  readonly refreshGitea: () => Promise<unknown>;
}

export interface RuntimeProviderManagersCtx {
  late: RuntimeProviderManagersLate;
  getState: () => AppState;
  AzureDevOpsManagerImpl: new (...args: Untyped[]) => Untyped;
  shared: RuntimeSharedState;
  credentialStore: Untyped;
  azureReviewStore: Untyped;
  reviewBridgeStore: Untyped;
  auditLogStore: ReturnType<typeof createAzureAuditLogStore>;
  dependencies: RuntimeDependencies;
  execFileTextImpl: Untyped;
  reviewBridgeRoot: string;
  GitHubManagerImpl: new (...args: Untyped[]) => Untyped;
  GitLabManagerImpl: new (...args: Untyped[]) => Untyped;
  store: Untyped;
  userDataPath: string;
}

export function createRuntimeProviderManagers(ctx: RuntimeProviderManagersCtx) {
  const {
    late,
    getState,
    AzureDevOpsManagerImpl,
    shared,
    credentialStore,
    azureReviewStore,
    reviewBridgeStore,
    auditLogStore,
    dependencies,
    execFileTextImpl,
    reviewBridgeRoot,
    GitHubManagerImpl,
    GitLabManagerImpl,
    store,
    userDataPath,
  } = ctx;
  const automationEventBus = new AutomationEventBus();
  const automationCheckTracker = new AutomationCheckTracker((event) => automationEventBus.publish(event));
  function providerConnectionsFromSettings(
    integrations: AppState["settings"]["integrations"],
    provider: ReviewProviderId,
  ): Array<{ id: string; profileId?: string; enabled?: boolean }> {
    // eslint-disable-next-line security/detect-object-injection -- settingsKey comes from the provider registry
    return integrations[REVIEW_PROVIDERS[provider].settingsKey].connections;
  }
  function wantsAutomationClosure(reference: AutomationPrReference): boolean {
    const at = new Date().toISOString();
    const integrations = getState().settings.integrations;
    const connections = providerConnectionsFromSettings(integrations, reference.source);
    if (
      !connections.some(
        (connection) =>
          connection.id === reference.connectionId &&
          (connection.profileId || "default") === reference.profileId &&
          connection.enabled !== false,
      )
    )
      return false;
    return getState().workspaces.some((workspace) => {
      if (workspace.kind !== "automation" || !workspace.automation) return false;
      const rule = {
        workspaceId: workspace.id,
        profileId: workspace.profileId || "default",
        automation: workspace.automation,
      };
      return (["pr-merged", "pr-closed"] as const).some((kind) =>
        matchesAutomationEvent(rule, automationPrTerminalEvent(reference, kind, at, "")),
      );
    });
  }
  function wantsAutomationChecks(source: ReviewProviderId, summary: Record<string, unknown>): boolean {
    const repository = summary.repository as { fullName?: string; name?: string } | undefined;
    const pr = summary.pullRequest as { targetRefName?: string } | undefined;
    const targetBranch = String(pr?.targetRefName || "").replace(/^refs\/heads\//u, "");
    return getState().workspaces.some((workspace) => {
      const definition = workspace.automation;
      const trigger = definition?.trigger;
      if (workspace.kind !== "automation" || !definition?.enabled || trigger?.type !== "event") return false;
      if (
        trigger.source !== source ||
        !trigger.kinds.some(
          (kind) =>
            kind === "pr-checks-failed" ||
            kind === "pr-check-finished" ||
            ((source === "gitlab" || source === "gitea") && kind === "pr-checks-passed"),
        )
      )
        return false;
      if ((workspace.profileId || "default") !== summary.profileId) return false;
      if (trigger.connectionId && trigger.connectionId !== summary.connectionId) return false;
      if (
        trigger.repositories?.length &&
        !matchesAutomationRepository(source, trigger.repositories, repository?.fullName || repository?.name || "")
      )
        return false;
      if (!matchesAutomationRole(trigger.role, summary.role as "author" | "reviewer" | "observer" | undefined))
        return false;
      if (
        trigger.targetBranches?.length &&
        !trigger.targetBranches.some((branch) => branch.replace(/^refs\/heads\//u, "") === targetBranch)
      )
        return false;
      return true;
    });
  }
  const azure = new AzureDevOpsManagerImpl({
    wantsAutomationClosure,
    onAutomationClosure: (event: AutomationEvent) => shared.deliverAutomationClosure(event),
    wantsAutomationChecks: (summary: Record<string, unknown>) => wantsAutomationChecks("azure-devops", summary),
    onAutomationChecks: (summary: Record<string, unknown>, detectedAt: string) =>
      automationCheckTracker.observe("azure-devops", summary, detectedAt),
    onReviewActivity: (
      events: readonly import("./shared/review-activity.js").ReviewActivityEvent[],
      detectedAt: string,
    ) => automationEventBus.publishReviewActivity(events, detectedAt),
    credentialStore,
    reviewStore: azureReviewStore,
    reviewBridgeStore,
    auditLogStore,
    fetchImpl: dependencies.fetchImpl || globalThis.fetch,
    execFileTextImpl,
  });
  const githubAuditLogDbPath = path.join(reviewBridgeRoot, "github-audit-log.db");
  const githubAuditLogStore = createGitHubAuditLogStore(githubAuditLogDbPath);
  const github = new GitHubManagerImpl({
    wantsAutomationClosure,
    onAutomationClosure: (event: AutomationEvent) => shared.deliverAutomationClosure(event),
    onAutomationChecks: (summary: Record<string, unknown>, detectedAt: string) =>
      automationCheckTracker.observe("github", summary, detectedAt),
    onReviewActivity: (
      events: readonly import("./shared/review-activity.js").ReviewActivityEvent[],
      detectedAt: string,
    ) => automationEventBus.publishReviewActivity(events, detectedAt),
    wantsAutomationChecks: (summary: Record<string, unknown>) => wantsAutomationChecks("github", summary),
    credentialStore,
    reviewStore: azureReviewStore,
    reviewBridgeStore,
    auditLogStore: githubAuditLogStore,
    fetchImpl: dependencies.fetchImpl || globalThis.fetch,
    execFileTextImpl,
  });
  const gitlabAuditLogDbPath = path.join(reviewBridgeRoot, "gitlab-audit.db");
  const gitlabAuditLogStore = createGitLabAuditLogStore(gitlabAuditLogDbPath);
  // GitLab shares the tracked-MR store instance with the other providers (azure-review.json): every prKey starts
  // with its connection id and connection ids are unique across providers, so keys never collide.
  const gitlab = new GitLabManagerImpl({
    wantsAutomationClosure,
    onAutomationClosure: (event: AutomationEvent) => shared.deliverAutomationClosure(event),
    onAutomationChecks: (summary: Record<string, unknown>, detectedAt: string) =>
      automationCheckTracker.observe("gitlab", summary, detectedAt),
    onReviewActivity: (
      events: readonly import("./shared/review-activity.js").ReviewActivityEvent[],
      detectedAt: string,
    ) => automationEventBus.publishReviewActivity(events, detectedAt),
    wantsAutomationChecks: (summary: Record<string, unknown>) => wantsAutomationChecks("gitlab", summary),
    credentialStore,
    reviewStore: azureReviewStore,
    reviewBridgeStore,
    auditLogStore: gitlabAuditLogStore,
    fetchImpl: dependencies.fetchImpl || globalThis.fetch,
    execFileTextImpl,
    // A probe that learned whether the instance has approval state is remembered across restarts. The connection is
    // looked up inside the mutator (the probe ran across an await), so one deleted meanwhile is simply skipped.
    onCapabilitiesProbed: async (connectionId: string, capabilities: GitLabConnectionCapabilities) => {
      await store.mutate((draft: AppState) => {
        const stored = draft.settings.integrations.gitlab.connections.find((c) => c.id === connectionId);
        if (stored) stored.capabilities = { ...capabilities };
      });
    },
  });
  // Review Git operations record the PR source baseline (and lazily captured
  // source identity) through normal app state — same atomic store write.
  const giteaAuditLogStore = createGiteaAuditLogStore(path.join(reviewBridgeRoot, "gitea-audit.db"));
  const gitea = new GiteaManager({
    credentialStore,
    reviewStore: azureReviewStore,
    reviewBridgeStore,
    auditLogStore: giteaAuditLogStore,
    fetchImpl: dependencies.fetchImpl || globalThis.fetch,
    execFileTextImpl,
    connections: () => (getGiteaSettings().enabled ? getGiteaSettings().connections : []),
    wantsAutomationClosure,
    onAutomationClosure: (event) => shared.deliverAutomationClosure(event),
    wantsChecks: (summary) => wantsAutomationChecks("gitea", summary),
    onChecks: (summary, detectedAt) => automationCheckTracker.observe("gitea", summary, detectedAt),
    onReviewActivity: (events, detectedAt) => automationEventBus.publishReviewActivity(events, detectedAt),
  });
  const reviewMetadataStore = createReviewMetadataStore(store);
  gitea.setReviewWorkspaceMetadataStore(reviewMetadataStore);
  azure.setReviewWorkspaceMetadataStore?.(reviewMetadataStore);
  github.setReviewWorkspaceMetadataStore?.(reviewMetadataStore);
  gitlab.setReviewWorkspaceMetadataStore?.(reviewMetadataStore);
  /** The provider manager for a registry id; an unknown provider is an error, never Azure. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const managersByProvider: Record<ReviewProviderId, any> = { "azure-devops": azure, github, gitlab, gitea };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function managerForProvider(provider: unknown): any {
    return managersByProvider[requireReviewProvider(provider).id];
  }
  function getAzureSettings(state = getState()) {
    return (
      state.settings?.integrations?.azureDevops || {
        enabled: true,
        reviewRoot: path.join(userDataPath, "azure-pr"),
        defaultPollSeconds: 120,
        connections: [],
      }
    );
  }
  function getAzureConnections(state = getState()) {
    const all = getAzureSettings(state).connections || [];
    // Include connections for every profile that is open in some window —
    // see shared/runtime-provider-guards.ts#filterConnectionsByOpenProfiles.
    return filterConnectionsByOpenProfiles(all, state.windowSlots);
  }
  function getGitHubSettings(state = getState()) {
    return (
      state.settings?.integrations?.github || {
        enabled: true,
        reviewRoot: path.join(userDataPath, "github-pr"),
        defaultPollSeconds: 120,
        connections: [],
      }
    );
  }
  function getGitHubConnections(state = getState()) {
    const all = getGitHubSettings(state).connections || [];
    // See getAzureConnections for why we union over all open windowSlot
    // profiles rather than just slot[0].
    return filterConnectionsByOpenProfiles(all, state.windowSlots);
  }
  function getGitLabSettings(state = getState()) {
    return (
      state.settings?.integrations?.gitlab || {
        enabled: true,
        reviewRoot: path.join(userDataPath, "gitlab-mr"),
        defaultPollSeconds: 120,
        connections: [],
      }
    );
  }
  function getGitLabConnections(state = getState()) {
    const all = getGitLabSettings(state).connections || [];
    // Same union over every open window slot's profile as the other providers.
    return filterConnectionsByOpenProfiles(all, state.windowSlots);
  }
  function getGiteaSettings(state = getState()): AppState["settings"]["integrations"]["gitea"] {
    return (
      state.settings.integrations.gitea ?? {
        enabled: true,
        reviewRoot: path.join(userDataPath, REVIEW_PROVIDERS.gitea.reviewRootDir),
        defaultPollSeconds: 120,
        connections: [],
      }
    );
  }
  function getGiteaConnections(state = getState()) {
    const settings = getGiteaSettings(state);
    return settings.enabled ? settings.connections : [];
  }
  /** Refresh one provider's inbox through the lifecycle the registry id names. */
  function refreshProvider(provider: ReviewProviderId): Promise<unknown> {
    const refreshers = {
      "azure-devops": late.refreshAzure,
      github: late.refreshGitHub,
      gitlab: late.refreshGitLab,
      gitea: late.refreshGitea,
    };

    return refreshers[requireReviewProvider(provider).id]();
  }
  /** `settings.integrations.<provider>` through the same getters the per-provider code uses. */
  function getProviderSettings(provider: ReviewProviderId, state = getState()) {
    const getters = {
      "azure-devops": getAzureSettings,
      github: getGitHubSettings,
      gitlab: getGitLabSettings,
      gitea: getGiteaSettings,
    };

    return getters[requireReviewProvider(provider).id](state);
  }
  /**
   * Return all provider connections (Azure DevOps, GitHub and GitLab)
   * visible to any profile currently open in some window. Used for the
   * payload's connection listing — the renderer filters this further by
   * its own window's profile when building the picker.
   *
   * Do NOT use for resolving the connection for a specific workspace's git
   * op — use getProviderConnectionsForProfile(workspace.profileId) instead.
   * Filtering by windowSlots[0]?.profileId (the previous behavior) silently
   * dropped connections that belonged to a non-primary window's profile.
   */
  function getAllProviderConnections(state = getState()) {
    return [
      ...getAzureConnections(state).map((c) => ({ ...c, provider: "azure-devops" as const })),
      ...getGitHubConnections(state).map((c) => ({ ...c, provider: "github" as const })),
      ...getGitLabConnections(state).map((c) => ({ ...c, provider: "gitlab" as const })),
      ...getGiteaConnections(state).map((c) => ({ ...c, provider: "gitea" as const })),
    ];
  }
  /**
   * Return provider connections owned by `profileId`. Right scope for
   * authenticated git operations: a workspace's connection must come from
   * the SAME profile as the workspace, never from "whichever profile happens
   * to be in windowSlots[0]".
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function getProviderConnectionsForProfile(state: AppState, profileId: string): any[] {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const match = (c: any) => (c.profileId || "default") === profileId;
    // Tagged with the provider so git auth scopes the token to the right host (GitLab has its own origin and login).
    const azureConns = (getAzureSettings(state).connections || [])
      .filter(match)
      .map((c) => ({ ...c, provider: "azure-devops" as const }));
    const githubConns = (getGitHubSettings(state).connections || [])
      .filter(match)
      .map((c) => ({ ...c, provider: "github" as const }));
    const gitlabConns = (getGitLabSettings(state).connections || [])
      .filter(match)
      .map((c) => ({ ...c, provider: "gitlab" as const }));
    const giteaConns = getGiteaConnections(state)
      .filter((c) => c.enabled && match(c))
      .map((c) => ({ ...c, provider: "gitea" as const }));
    return [...azureConns, ...githubConns, ...gitlabConns, ...giteaConns];
  }
  /**
   * Resolve the provider connection for a workspace's git operations.
   * Returns `null` when the workspace has no connectionId assigned or the
   * connection cannot be found (falls back to system git credentials).
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function resolveGitConnection(workspace: any) {
    const connectionId =
      workspace?.connectionId || workspace?.review?.connectionId || workspace?.quickfix?.connectionId;
    if (!connectionId) {
      return null;
    }
    const profileId = String(workspace?.profileId || "default");
    const connections = getProviderConnectionsForProfile(getState(), profileId);
    return connections.find((c) => c.id === connectionId && c.enabled !== false) || null;
  }
  function normalizeFsPath(value: string): string {
    const resolved = path.resolve(String(value || "").trim() || ".");
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function parseAzureReviewWorkspaceHint(workspace: any) {
    const cwd = String(workspace?.cwd || "");
    const cwdMatch = cwd.match(/[\\/]pr-(\d+)(?:[\\/]|$)/i);
    const nameMatch = String(workspace?.name || "").match(/\bPR\s*#(\d+)\b/i);
    const prId = Number.parseInt(cwdMatch?.[1] || nameMatch?.[1] || "", 10);
    const connectionPathKey = cwdMatch ? path.basename(path.dirname(cwd)) : "";
    return {
      prId: Number.isInteger(prId) ? prId : null,
      connectionPathKey: String(connectionPathKey || "")
        .trim()
        .toLowerCase(),
    };
  }
  function getReviewBridgeSnapshot(state = getState()) {
    try {
      const prKeys = new Set([
        ...REVIEW_PROVIDER_IDS.flatMap((provider) =>
          Object.keys(managerForProvider(provider).getSnapshot().pullRequests || {}),
        ),
        ...(state.workspaces || [])
          .map((workspace: WorkspaceState) =>
            isReviewProviderId(workspace.review?.provider) ? workspace.review!.prKey : "",
          )
          .filter(Boolean),
      ]);
      const pullRequests: Record<string, unknown> = {};
      const processInfo = {
        execPath: process.execPath,
        platform: process.platform,
        defaultApp: Boolean((process as NodeJS.Process & { defaultApp?: boolean }).defaultApp),
        isElectron: Boolean(process.versions.electron),
      };
      for (const prKey of prKeys) {
        const context = reviewBridgeStore.getPullRequestContext?.(prKey);
        if (context) {
          let mcpSpec = null;
          try {
            mcpSpec = buildMcpServerSpec({ context, processInfo });
          } catch {}
          pullRequests[prKey] = {
            ...context,
            cliPath: reviewBridgeCliPath,
            mcpServerSpec: mcpSpec,
          };
        }
      }
      return {
        rootPath: reviewBridgeStore.getRootPath?.() || reviewBridgeRoot,
        databasePath: reviewBridgeStore.getDatabasePath?.() || "",
        pullRequests,
        agentPrompts: reviewBridgeStore.getAgentPrompts?.() || [],
      };
    } catch {
      // Store may be closed during shutdown
      return { rootPath: reviewBridgeRoot, databasePath: "", pullRequests: {}, agentPrompts: [] };
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function createAzureWorkspaceReviewPanels(tabTemplates: any[] = []) {
    const preferredTemplates = ["shell", "claude", "codex"];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const selected: any[] = [];

    for (const templateId of preferredTemplates) {
      const template = tabTemplates.find((entry) => entry.id === templateId);
      if (template) {
        selected.push(template);
      }
    }
    if (!selected.length) {
      selected.push(...tabTemplates.slice(0, 3));
    }
    if (!selected.length) {
      selected.push(
        { title: "Shell", command: "" },
        { title: "Claude Code", command: "claude" },
        { title: "Codex", command: "codex" },
      );
    }

    return selected.map((template, index) => ({
      id: `panel-${randomUUID()}`,
      title: template.title || (index === 0 ? "Shell" : `Panel ${index + 1}`),
      command: template.command || "",
      shell: true,
      startup: template.startup || (index === 0 ? APP_CONFIG.ui.defaultPanelStartup : APP_CONFIG.ui.manualPanelStartup),
    }));
  }

  return {
    getAzureConnections,
    getGitHubConnections,
    getGitLabConnections,
    getGiteaSettings,
    getAllProviderConnections,
    getReviewBridgeSnapshot,
    azure,
    github,
    gitlab,
    gitea,
    managerForProvider,
    getGiteaConnections,
    getAzureSettings,
    getGitHubSettings,
    getGitLabSettings,
    parseAzureReviewWorkspaceHint,
    normalizeFsPath,
    createAzureWorkspaceReviewPanels,
    githubAuditLogStore,
    gitlabAuditLogStore,
    giteaAuditLogStore,
    providerConnectionsFromSettings,
    automationEventBus,
    resolveGitConnection,
    getProviderSettings,
    refreshProvider,
    api: {
      async giteaQuickFixListRepos(input: { connectionId: string; search?: string }, profileId: string) {
        return gitea.listRepositories(input.connectionId, profileId, input.search);
      },
      async giteaQuickFixListBranches(input: { connectionId: string; repository: string }, profileId: string) {
        const session = gitea.session(input.connectionId, profileId);
        const result = await session.repository(input.repository).branches();
        session.assertCurrent();
        return { branches: result.items.map((branch) => branch.name) };
      },
    },
  };
}
