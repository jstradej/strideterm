import type { AppState } from "../shared/types/state.js";
import { randomUUID } from "node:crypto";
import type { createRuntimeWorkspaceRemoval } from "./runtime-workspace-removal.js";
import type { AgentTaskRunner } from "./agent-task-runner.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { createRuntimePayload } from "./runtime-payload.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

/** Values createRuntime creates after this module; each is read where the moved code reads it. */
export interface RuntimeProfilesLate {
  readonly taskRunner: AgentTaskRunner;
  readonly stopAutomationRuns: (...args: Untyped[]) => Untyped;
  readonly jiraCache: Untyped;
  readonly providerHandlers: Untyped;
}

export interface RuntimeProfilesCtx {
  late: RuntimeProfilesLate;
  store: Untyped;
  broadcastState: () => void;
  getPayload: ReturnType<typeof createRuntimePayload>["getPayload"];
  getState: () => AppState;
  ACTIVE_TASK_STATES: ReadonlySet<string>;
  shared: RuntimeSharedState;
  removeAgentData: ReturnType<typeof createRuntimeWorkspaceRemoval>["removeAgentData"];
}

export function createRuntimeProfiles(ctx: RuntimeProfilesCtx) {
  const { late, store, broadcastState, getPayload, getState, ACTIVE_TASK_STATES, shared, removeAgentData } = ctx;

  return {
    api: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async saveProfile(profile: any) {
        await store.mutate((draft: AppState) => {
          const index = draft.profiles.findIndex((p) => p.id === profile.id);
          const normalized = {
            id: profile.id || `profile-${randomUUID()}`,
            name: profile.name || "Unnamed",
            color: profile.color || "#ffa424",
            workspaceIds: Array.isArray(profile.workspaceIds)
              ? profile.workspaceIds
              : Array.isArray(profile.projectIds)
                ? profile.projectIds
                : [],
            ...(profile.sidebarWorkspaceViewMode === "tree" || profile.sidebarWorkspaceViewMode === "recent"
              ? { sidebarWorkspaceViewMode: profile.sidebarWorkspaceViewMode }
              : {}),
          };
          if (index >= 0) {
            // Merge over the existing entry: rename/recolor must not wipe the
            // profile's legacy grid seed or lastActive restore ids.
            draft.profiles[index] = { ...draft.profiles[index], ...normalized };
          } else {
            draft.profiles.push(normalized);
          }
        });
        broadcastState();
        return getPayload();
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async deleteProfile(profileId: any, options: { taskAction?: "pause" | "stop" } = {}) {
        const state = getState();
        // Refuse if profile is open in any window slot
        const openSlot = (state.windowSlots || []).find((s) => s.profileId === profileId);
        if (openSlot) {
          const slots = state.windowSlots || [];
          const idx = slots.findIndex((s) => s.id === openSlot.id);
          throw new Error(`Profile is open in Window ${idx + 1}. Close that window first.`);
        }
        // Tasks keep running when their profile is merely not shown anywhere —
        // but DELETING the profile with live task agents must be an explicit
        // decision: pause them, stop them, or cancel. No silent stop, no
        // silent move to another profile.
        const activeTasks = state.workspaces.filter(
          (w) =>
            (w.profileId || "default") === profileId &&
            w.kind === "task" &&
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            ACTIVE_TASK_STATES.has(String((w as any).task?.state || "")),
        );
        if (activeTasks.length > 0) {
          const action = options?.taskAction;
          if (action !== "pause" && action !== "stop") {
            throw new Error(
              `Profile has ${activeTasks.length} running task agent${activeTasks.length === 1 ? "" : "s"}. ` +
                `Pass taskAction "pause" or "stop" to confirm what should happen to them.`,
            );
          }
          for (const task of activeTasks) {
            try {
              if (action === "pause") late.taskRunner.pauseTask(task.id);
              else late.taskRunner.stopTask(task.id);
            } catch (err) {
              log.warn("deleteProfile: task action failed, continuing", {
                workspaceId: task.id,
                action,
                err: (err as Error)?.message,
              });
            }
          }
        }
        const automationIds = getState()
          .workspaces.filter(
            (workspace) => workspace.kind === "automation" && (workspace.profileId || "default") === profileId,
          )
          .map((workspace) => workspace.id);
        if (automationIds.length) {
          await store.mutate((draft: AppState) => {
            for (const workspace of draft.workspaces) {
              if (!automationIds.includes(workspace.id) || !workspace.automation) continue;
              workspace.automation.enabled = false;
              workspace.automation.enabledAt = null;
              workspace.automation.disabledReason = "profile-removed";
              workspace.automation.updatedAt = new Date(
                Math.max(Date.now(), (Date.parse(workspace.automation.updatedAt) || 0) + 1),
              ).toISOString();
            }
          });
          for (const workspaceId of automationIds) await late.stopAutomationRuns(workspaceId);
          await shared.automationScheduler.refresh();
        }
        const jiraMerges: Array<{ profileId: string; fromWorkspaceId: string; toWorkspaceId: string }> = [];
        let jiraFallbackProfileId = "";
        await store.mutate((draft: AppState) => {
          for (const workspace of draft.workspaces) {
            if (
              workspace.kind === "automation" &&
              workspace.automation &&
              (workspace.profileId || "default") === profileId
            ) {
              workspace.automation.enabled = false;
              workspace.automation.enabledAt = null;
              workspace.automation.disabledReason = "profile-removed";
              workspace.automation.updatedAt = new Date(
                Math.max(Date.now(), (Date.parse(workspace.automation.updatedAt) || 0) + 1),
              ).toISOString();
            }
          }
          draft.profiles = draft.profiles.filter((p) => p.id !== profileId);
          if (draft.profiles.length === 0) {
            draft.profiles.push({ id: "default", name: "Default", color: "#6366f1", workspaceIds: [] });
          }
          // normalizeState reattaches the deleted profile's workspaces to this profile; Jira data follows them so
          // no connection, query or saved board is left behind under an id that no longer exists.
          const activeWorkspaceProfileId = draft.workspaces.find((w) => w.id === draft.activeWorkspaceId)?.profileId;
          const fallbackProfileId =
            (activeWorkspaceProfileId && draft.profiles.some((p) => p.id === activeWorkspaceProfileId)
              ? activeWorkspaceProfileId
              : null) ||
            draft.profiles[0]?.id ||
            "default";
          jiraFallbackProfileId = fallbackProfileId;
          const jira = draft.settings.integrations.jira as unknown as {
            connections: Array<{ profileId: string }>;
            queries: Array<{ profileId: string }>;
            repoBindings?: Array<{ profileId: string }>;
          };
          for (const list of [jira.connections, jira.queries, jira.repoBindings || []])
            for (const item of list) if (item.profileId === profileId) item.profileId = fallbackProfileId;
          const keptInbox = draft.workspaces.find(
            (w) => w.kind === "jira" && (w.profileId || "default") === fallbackProfileId,
          );
          if (keptInbox) {
            const mergedInboxIds = new Set(
              draft.workspaces
                .filter((w) => w.kind === "jira" && (w.profileId || "default") === profileId)
                .map((w) => w.id),
            );
            for (const id of mergedInboxIds)
              jiraMerges.push({ profileId: fallbackProfileId, fromWorkspaceId: id, toWorkspaceId: keptInbox.id });
            for (const w of draft.workspaces) {
              if (w.kind === "jira-board" && w.jiraBoard && mergedInboxIds.has(w.jiraBoard.parentWorkspaceId))
                w.jiraBoard.parentWorkspaceId = keptInbox.id;
            }
            draft.workspaces = draft.workspaces.filter((w) => !mergedInboxIds.has(w.id));
          }
        });
        await shared.jiraPolling?.disableProfile(profileId).catch((err: unknown) => {
          log.warn("deleteProfile: could not disable Jira polling for the deleted profile", { err: String(err) });
        });
        if (!late.jiraCache.reassignProfile(profileId, jiraFallbackProfileId))
          log.warn("deleteProfile: Jira saved views could not be moved to the fallback profile", {
            fromProfileId: profileId,
            toProfileId: jiraFallbackProfileId,
          });
        for (const merge of jiraMerges)
          if (!late.jiraCache.reassignWorkspace(merge.profileId, merge.fromWorkspaceId, merge.toWorkspaceId))
            log.warn("deleteProfile: Jira saved views of a merged inbox could not be moved", {
              profileId: merge.profileId,
              fromWorkspaceId: merge.fromWorkspaceId,
              toWorkspaceId: merge.toWorkspaceId,
            });
        late.providerHandlers.forgetJiraProfileViewState(profileId);
        void removeAgentData(profileId);
        try {
          const moved = await late.providerHandlers.moveJiraProfileWriteJournal(profileId, jiraFallbackProfileId);
          if (moved) log.info("deleteProfile: Jira write history moved to the fallback profile", { count: moved });
        } catch (err) {
          log.warn("deleteProfile: Jira write history could not be moved to the fallback profile", {
            err: err instanceof Error ? err.name : "error",
          });
        }
        await shared.sshMcpBroker?.revokeInvalid();
        await shared.internalMcpBroker?.revokeInvalid();
        // Fallback any remote clients that were on the deleted profile — in EVERY registry, because a
        // browser viewer and a mobile relay viewer can both be sitting on the profile being deleted.
        for (const registry of shared._remoteClientRegistries) registry.fallbackDeletedProfile(profileId, getState());
        broadcastState();
        return getPayload();
      },
    },
  };
}
