import type { JiraConnection, JiraManager } from "./jira/jira-manager.js";
import path from "node:path";
import {
  type JiraPollingState,
  sanitizeJiraPollingState,
  createJiraPollingStoreAdapter,
  JiraPollingService,
} from "./jira/jira-polling.js";
import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "./shared/fs-durable.js";
import { clampJiraPollSeconds } from "../shared/jira-poll-interval.js";
import { pollJiraQuery } from "./jira/jira-polling-runtime.js";
import { logJiraRecovered, logJiraFailure } from "./jira/jira-failure-log.js";
import { jiraPollToAutomationEvent } from "./automations/automation-event-bus.js";
import { buildExternalNotificationEvent } from "./notifications/external-notification-event.js";
import type { createRuntimeAttentionManager } from "./runtime-attention.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { AppState } from "../shared/types/state.js";
import { getLogger } from "./logger.js";

const jiraLog = getLogger("jira");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

export interface RuntimeJiraPollingCtx {
  jiraManager: JiraManager;
  getState: () => AppState;
  userDataPath: string;
  shared: RuntimeSharedState;
  broadcastState: () => void;
  automationEventBus: Untyped;
  raiseAlertBase: ReturnType<typeof createRuntimeAttentionManager>["raiseAlert"];
}

export function createRuntimeJiraPolling(ctx: RuntimeJiraPollingCtx) {
  const { jiraManager, getState, userDataPath, shared, broadcastState, automationEventBus, raiseAlertBase } = ctx;
  const jiraManagerForMcp = jiraManager;
  const jiraConnections = (): JiraConnection[] =>
    (getState().settings.integrations.jira?.connections || []) as JiraConnection[];
  const jiraPollingStatePath = path.join(userDataPath, "jira-polling-state.json");
  let jiraPollingSaveQueue: Promise<unknown> = Promise.resolve();
  const loadJiraPollingStateFile = async (): Promise<JiraPollingState | undefined> => {
    let raw: string;
    try {
      raw = await readFile(jiraPollingStatePath, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      const parsed = sanitizeJiraPollingState(JSON.parse(raw));
      if (!parsed) jiraLog.warn("jira polling state file was not understood and has been reset");
      return parsed;
    } catch (error) {
      jiraLog.warn("jira polling state file is corrupt and has been reset", {
        err: error instanceof Error ? error.name : "error",
      });
      return undefined;
    }
  };
  const saveJiraPollingStateFile = (state: JiraPollingState): Promise<void> => {
    const write = jiraPollingSaveQueue.then(() => writeFileAtomic(jiraPollingStatePath, JSON.stringify(state)));
    jiraPollingSaveQueue = write.catch(() => undefined);
    return write;
  };
  const jiraPollingStore = createJiraPollingStoreAdapter(loadJiraPollingStateFile, saveJiraPollingStateFile);
  const lastJiraPollVisibleStatus = new Map<string, string>();
  async function syncJiraPolling(): Promise<void> {
    try {
      await syncJiraPollingNow();
    } catch (error) {
      jiraLog.warn("jira polling could not be reconciled with the saved queries", {
        err: error instanceof Error ? error.name : "error",
      });
    }
  }
  async function syncJiraPollingNow(): Promise<void> {
    const service = shared.jiraPolling;
    if (!service) return;
    const state = getState();
    const queries = (state.settings.integrations.jira?.queries || []) as Array<{
      id: string;
      connectionId: string;
      profileId: string;
      jql: string;
      notificationsEnabled?: boolean;
      pollSeconds?: number;
    }>;
    const connections = jiraConnections();
    const enabledKeys = new Set<string>();
    for (const query of queries) {
      const connection = connections.find(
        (item) => item.id === query.connectionId && item.profileId === query.profileId && item.enabled,
      );
      const automationWatchesQuery = state.workspaces.some((workspace) => {
        const automation = workspace.automation;
        return (
          workspace.kind === "automation" &&
          (workspace.profileId || "default") === query.profileId &&
          automation?.enabled === true &&
          automation.trigger.type === "event" &&
          automation.trigger.source === "jira" &&
          automation.trigger.jiraQueryId === query.id &&
          (!automation.trigger.connectionId || automation.trigger.connectionId === query.connectionId)
        );
      });
      if (!connection || (query.notificationsEnabled !== true && !automationWatchesQuery)) continue;
      const key = JSON.stringify([query.profileId, query.connectionId, query.id]);
      enabledKeys.add(key);
      await service
        .enable({
          profileId: query.profileId,
          connectionId: query.connectionId,
          queryId: query.id,
          query: query.jql,
          intervalMs:
            clampJiraPollSeconds(
              query.pollSeconds || connection.pollSeconds || state.settings.integrations.jira.defaultPollSeconds,
            ) * 1000,
          enabled: true,
        })
        .catch((error) =>
          jiraLog.warn("jira polling configuration was rejected", {
            queryId: query.id,
            err: error instanceof Error ? error.name : "error",
          }),
        );
    }
    for (const config of await service.listEnabled()) {
      if (!enabledKeys.has(JSON.stringify([config.profileId, config.connectionId, config.queryId])))
        await service.disable(config);
    }
  }

  function createPollingService(): void {
    shared.jiraPolling = new JiraPollingService({
      store: jiraPollingStore,
      poller: async (request) => {
        const connection = jiraConnections().find(
          (item) => item.id === request.connectionId && item.profileId === request.profileId && item.enabled,
        );
        if (!connection) return { kind: "unsupported", reasonCode: "connection-unavailable" };
        return pollJiraQuery(request, async (cursor, limit) => ({
          ...(await jiraManagerForMcp.pollSearchPage(connection, request.query, limit, cursor)),
          cache: {},
        }));
      },
      onStatus: (status) => {
        const scope = `poll:${status.queryId}`;
        if (status.status === "idle") logJiraRecovered(status.connectionId, scope);
        else if (status.status !== "polling")
          logJiraFailure(
            { connectionId: status.connectionId, scope, code: status.reasonCode ?? status.status },
            { queryId: status.queryId, pollStatus: status.status },
          );
        const key = JSON.stringify([status.profileId, status.connectionId, status.queryId]);
        const visible = status.status === "polling" ? undefined : `${status.status}:${status.reasonCode ?? ""}`;
        if (visible !== undefined && lastJiraPollVisibleStatus.get(key) !== visible) {
          lastJiraPollVisibleStatus.set(key, visible);
          broadcastState();
        }
      },
      onNotification: (notification) => {
        automationEventBus.publish(jiraPollToAutomationEvent(notification));
        const state = getState();
        const query = state.settings.integrations.jira.queries.find(
          (item) =>
            item.id === notification.queryId &&
            item.connectionId === notification.connectionId &&
            item.profileId === notification.profileId,
        );
        if (!query?.notificationsEnabled) return;
        const workspace = state.workspaces.find(
          (item) => item.kind === "jira" && String(item.profileId || "default") === notification.profileId,
        );
        const jiraIssueRef = {
          provider: "jira" as const,
          connectionId: notification.connectionId,
          issueId: notification.issueId,
          issueKey: notification.issueKey,
        };
        if (workspace) {
          const jiraAlertPanelId = `jira:${notification.connectionId}:${notification.issueId}`;
          raiseAlertBase({
            projectId: workspace.id,
            panelId: jiraAlertPanelId,
            sessionId: `jira:${workspace.id}:${notification.connectionId}:${notification.issueId}`,
            title: `${notification.issueKey} ${notification.type}`,
            kind: "jira",
            detail: "Jira issue changed in an opted-in saved query.",
            jiraIssueRef,
          });
        }
        shared.externalNotificationEvents.emit(
          "event",
          buildExternalNotificationEvent({
            eventId: notification.eventId,
            profileId: notification.profileId,
            workspaceId: workspace?.id || "",
            kind: "jira",
            title: `${notification.issueKey} ${notification.type}`,
            detail: `Jira issue ${notification.type} in an opted-in saved query.`,
            connectionId: notification.connectionId,
            issueId: notification.issueId,
            issueKey: notification.issueKey,
            activity: notification.issueKey,
          }),
        );
      },
    });
  }

  return {
    syncJiraPolling,
    jiraManagerForMcp,
    jiraConnections,
    loadJiraPollingStateFile,
    saveJiraPollingStateFile,
    createPollingService,
  };
}
