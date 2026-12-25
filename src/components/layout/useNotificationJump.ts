import type { useAppStore } from "../../stores/app.js";
import { needsNotificationReview, type useNotificationStore } from "../../stores/notifications.js";
import type { NotificationInboxSession as NotificationSession } from "../../stores/notifications.js";
import type { useUsageWarningsStore } from "../../stores/usage-warnings.js";
import type { useSandboxRequestsStore } from "../../stores/sandbox-requests.js";
import type { useNotificationProfileScope } from "../../composables/useNotificationProfileScope.js";
import type { usePullRequestReviewAction } from "../../composables/usePullRequestReviewAction.js";
import type { Transport } from "../../transport.js";
import type { StatePayload, WorkspaceState } from "../../../electron/shared/types/state.js";
import type { OperationFinished } from "../../../electron/shared/operation-events.js";
import {
  REVIEW_PROVIDERS,
  reviewProviderInfo,
  type ReviewProviderId,
} from "../../../electron/shared/review-providers.js";

export function useNotificationJump(ctx: {
  appStore: ReturnType<typeof useAppStore>;
  notifStore: ReturnType<typeof useNotificationStore>;
  usageWarnings: ReturnType<typeof useUsageWarningsStore>;
  sandboxRequests: ReturnType<typeof useSandboxRequestsStore>;
  api: Transport | null;
  reviewAction: ReturnType<typeof usePullRequestReviewAction>;
  activeProfileId: ReturnType<typeof useNotificationProfileScope>["activeProfileId"];
}) {
  const { appStore, notifStore, usageWarnings, sandboxRequests, api, reviewAction, activeProfileId } = ctx;

  type ReviewInboxFocus = {
    provider: ReviewProviderId;
    connectionId: string;
    prKey: string;
    profileId: string;
    workspaceId: string;
  };
  type ReviewCommentFocus = ReviewInboxFocus & {
    target: import("../../../electron/shared/review-notification-target.js").ReviewNotificationCommentTarget;
  };

  type ReviewConnectionSettings = { id: string; profileId?: string; enabled?: boolean };
  type ReviewProviderSettings = { connections?: ReviewConnectionSettings[] };
  type ReviewIntegrations = Record<string, ReviewProviderSettings>;

  function resolveReviewInboxFocus(s: NotificationSession): ReviewInboxFocus | null {
    const info = reviewProviderInfo(s.meta?.provider);
    if (!info) return null;
    const provider = info.id;
    const connectionId = String(s.meta?.connectionId || "");
    const prKey = String(s.meta?.prKey || "");
    if (!connectionId || !prKey) return null;
    const settings = appStore.payload?.appState?.settings?.integrations as ReviewIntegrations | undefined;
    const providerSettings = settings?.[info.settingsKey];
    const connection = providerSettings?.connections?.find((item) => item.id === connectionId);
    const profileId = String(s.meta?.profileId || connection?.profileId || "default");
    if (connection && String(connection.profileId || "default") !== profileId) return null;
    return { provider, connectionId, prKey, profileId, workspaceId: "" };
  }

  function resolveJumpTarget(s: NotificationSession): {
    workspaceId: string;
    viewId: string;
    pullRequestFocus?: ReviewInboxFocus;
    reviewCommentFocus?: ReviewCommentFocus;
  } {
    if (s.category === "usage-limit") {
      // The entry's own view id names the warning, not a tab: lead to the first tab the warning lists.
      const first = usageWarnings.active.find((warning) => warning.id === s.meta?.warningId)?.sessions[0];
      return { workspaceId: first?.workspaceId || "", viewId: first?.sessionId || "" };
    }
    if (s.category !== "review") {
      if (s.meta?.companionQuestion || s.meta?.taskFailure) {
        const workspace = appStore.payload?.appState?.workspaces?.find((item) => item.id === s.workspaceId);
        const dashboard = workspace?.panels?.find((panel) => panel.command === "__task-dashboard__");
        return {
          workspaceId: s.workspaceId || "",
          viewId: dashboard ? `task-dashboard:${dashboard.id}` : s.viewId || "",
        };
      }
      if (s.category === "automation") {
        const workspaceId = s.workspaceId || "";
        const workspace = appStore.payload?.appState?.workspaces?.find((item) => item.id === workspaceId);
        const dashboard = workspace?.panels?.find((panel) => panel.command === "__automation-dashboard__");
        return { workspaceId, viewId: dashboard ? `automation-dashboard:${dashboard.id}` : "" };
      }
      if (s.category === "jira") {
        const workspaceId = s.workspaceId || "";
        return { workspaceId, viewId: workspaceId ? `jira:${workspaceId}` : "" };
      }
      // Follow the tab to wherever it is currently PRESENTED: a Primary alerting
      // mid-companion-loop lives in the task workspace, and jumping to its owner
      // would land on a workspace that no longer shows it. Ownership is
      // unchanged — only the destination of this click is.
      const viewId = s.viewId || "";
      const workspaceId = s.meta?.alertSessionId ? viewId.split(":")[0] : s.workspaceId || "";
      const panelId = viewId.startsWith(`${workspaceId}:`) ? viewId.slice(workspaceId.length + 1) : "";
      const host = panelId ? appStore.getCompanionPrimaryHost(workspaceId, panelId) : null;
      if (host) return { workspaceId: host.taskWorkspaceId, viewId: host.viewId };
      return { workspaceId, viewId };
    }
    const workspaces = appStore.payload?.appState?.workspaces || [];
    const focus = resolveReviewInboxFocus(s);
    if (!focus) {
      if (s.meta?.kind !== "connection-error") return { workspaceId: "", viewId: "" };
      const info = reviewProviderInfo(s.meta?.provider);
      if (!info) return { workspaceId: "", viewId: "" };
      const connectionId = String(s.meta?.connectionId || "");
      const settings = appStore.payload?.appState?.settings?.integrations as ReviewIntegrations | undefined;
      const providerSettings = settings?.[info.settingsKey];
      const connection = providerSettings?.connections?.find((item) => item.id === connectionId);
      if (!connectionId || !connection) return { workspaceId: "", viewId: "" };
      const profileId = String(s.meta?.profileId || connection.profileId || "default");
      if (String(connection.profileId || "default") !== profileId) return { workspaceId: "", viewId: "" };
      const inboxKind = info.workspaceKind;
      const inbox = workspaces.find(
        (workspace) => workspace.kind === inboxKind && String(workspace.profileId || "default") === profileId,
      );
      return { workspaceId: inbox?.id || "", viewId: "" };
    }
    const directIds = [s.meta?.reviewWorkspaceId, s.meta?.existingWorkspaceId, s.workspaceId]
      .map((id) => String(id || ""))
      .filter(Boolean);
    const direct = directIds
      .map((id) =>
        workspaces.find(
          (workspace) =>
            workspace.id === id &&
            String(workspace.profileId || "default") === focus.profileId &&
            workspace.review?.provider === focus.provider &&
            workspace.review?.connectionId === focus.connectionId &&
            workspace.review?.prKey === focus.prKey,
        ),
      )
      .find(Boolean);
    const currentReview =
      direct ||
      workspaces.find(
        (workspace) =>
          String(workspace.profileId || "default") === focus.profileId &&
          workspace.review?.provider === focus.provider &&
          workspace.review?.connectionId === focus.connectionId &&
          workspace.review?.prKey === focus.prKey,
      );
    const commentTarget =
      s.meta?.kind === "pr-new-comment"
        ? (s.meta?.commentTarget as ReviewCommentFocus["target"] | undefined)
        : undefined;
    if (currentReview) {
      return {
        workspaceId: currentReview.id,
        viewId: "",
        reviewCommentFocus: commentTarget
          ? { ...focus, workspaceId: currentReview.id, target: commentTarget }
          : undefined,
      };
    }

    const settings = appStore.payload?.appState?.settings?.integrations as ReviewIntegrations | undefined;
    const focusInfo = REVIEW_PROVIDERS[focus.provider];
    const providerSettings = settings?.[focusInfo.settingsKey];
    const connection = providerSettings?.connections?.find((item) => item.id === focus.connectionId);
    if (!connection || connection.enabled === false) return { workspaceId: "", viewId: "" };
    const inboxKind = focusInfo.workspaceKind;
    const inbox = workspaces.find(
      (workspace) => workspace.kind === inboxKind && String(workspace.profileId || "default") === focus.profileId,
    );
    return {
      workspaceId: inbox?.id || "",
      viewId: "",
      pullRequestFocus: inbox ? { ...focus, workspaceId: inbox.id } : undefined,
    };
  }

  /**
   * Navigate the app to a workspace/view, asking first when the target lives in
   * another profile. Shared by the Alerts jump and the Agents tab so the two
   * cannot drift. A result carries its identity across the workspace switch.
   */
  async function navigateToTarget(
    target: { workspaceId: string; viewId: string },
    reviewEventId?: string,
  ): Promise<boolean> {
    if (!target.workspaceId || !appStore.payload) return false;

    // Resolve the target workspace's profile and compare with the active profile.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const workspaces = (appStore.payload.appState?.workspaces || []) as any[];
    const targetWs = workspaces.find((w) => w.id === target.workspaceId);
    const targetProfileId = targetWs ? targetWs.profileId || "default" : null;
    const currentProfileId = appStore.myActiveProfileId || "default";

    if (targetProfileId && targetProfileId !== currentProfileId) {
      // Target session lives in another profile — ask before switching.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const profiles = (appStore.payload.appState?.profiles || []) as any[];
      const targetProfile = profiles.find((p) => p.id === targetProfileId);
      const profileName = targetProfile?.name || targetProfileId;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const confirmed = await (appStore as any).confirmInApp({
        title: "Switch profile?",
        message: `This session is in profile "${profileName}". Switch to that profile to open it?`,
        confirmLabel: "Switch",
        cancelLabel: "Cancel",
      });
      if (!confirmed) return false;
      const switched = await notifStore.runWithToast("Switch profile failed", () =>
        appStore.activateProfile(targetProfileId),
      );
      if (!switched) return false;
    }

    // A target that is already active activates nothing, and must still leave the dashboard.
    appStore.dashboardOpen = false;
    const activeWsId = appStore.myActiveWorkspaceId;
    if (activeWsId !== target.workspaceId) {
      // Route through the grid-aware wrapper so jumping to a non-grid
      // workspace from a notification doesn't dissolve the user's split.
      const opened = await notifStore.runWithToast("Open workspace failed", () =>
        appStore.activateWorkspaceInGrid(target.workspaceId),
      );
      if (!opened) return false;
    }
    if (target.viewId) {
      const opened = await notifStore.runWithToast("Open tab failed", () =>
        reviewEventId
          ? appStore.activateView(target.viewId, { requireConfirmation: true, reviewEventId })
          : appStore.activateView(target.viewId),
      );
      if (!opened) return false;
    }
    return true;
  }

  async function openAutomation(workspaceId: string): Promise<void> {
    const workspace = (appStore.filteredWorkspaces as WorkspaceState[]).find(
      (item) => item.id === workspaceId && item.kind === "automation",
    );
    if (!workspace) return;
    const dashboard = workspace.panels?.find((panel) => panel.command === "__automation-dashboard__");
    const opened = await navigateToTarget({
      workspaceId,
      viewId: dashboard ? `automation-dashboard:${dashboard.id}` : "",
    });
    if (opened && !notifStore.pinned) notifStore.closePanel();
  }

  const reviewNavigationInFlight = new Set<string>();

  async function navigateToStartedReview(record: {
    operationId?: string;
    workspaceId?: string;
    profileId?: string;
  }): Promise<void> {
    const operationId = record.operationId || "";
    const workspaceId = record.workspaceId || "";
    if (!operationId || !workspaceId || reviewNavigationInFlight.has(operationId)) return;
    if (record.profileId && record.profileId !== (activeProfileId.value || "default")) {
      reviewAction.markNavigated(operationId);
      return;
    }
    reviewNavigationInFlight.add(operationId);
    try {
      let targetExists =
        appStore.payload?.appState?.workspaces?.some((workspace) => workspace.id === workspaceId) || false;
      if (!targetExists && api?.getState) {
        const state = await api.getState();
        if ("appState" in state) appStore.adoptPayload(state as StatePayload);
        targetExists =
          appStore.payload?.appState?.workspaces?.some((workspace) => workspace.id === workspaceId) || false;
      }
      // The operation event can beat the workspace broadcast. Keep its accepted
      // id in local storage; the next authoritative payload will try navigation
      // again once the workspace arrives.
      if (!targetExists) return;
      const navigated = await navigateToTarget({ workspaceId, viewId: "" });
      if (navigated) reviewAction.markNavigated(operationId);
    } catch {
      // The start result remains persisted and can be reconciled on the next state push.
    } finally {
      reviewNavigationInFlight.delete(operationId);
    }
  }

  async function reconcileReviewOperationResults(rawResults: unknown): Promise<void> {
    if (!Array.isArray(rawResults)) return;
    for (const raw of rawResults) {
      if (!raw || typeof raw !== "object" || !("kind" in raw) || raw.kind !== "review.start") continue;
      const operation = raw as OperationFinished;
      const currentProfileId = activeProfileId.value || "default";
      if (operation.profileId && operation.profileId !== currentProfileId) continue;
      if (!("result" in operation)) {
        reviewAction.reconcileFinished(operation);
        continue;
      }
      const record = reviewAction.reconcileFinished({
        ...operation,
        result: {
          ...operation.result,
          workspaceId: operation.result.workspaceId || operation.workspaceId,
        },
      });
      if (record?.workspaceId) await navigateToStartedReview(record);
    }
  }

  async function jumpToSandboxRequest(s: NotificationSession): Promise<boolean> {
    const record = sandboxRequests.records.find((item) => item.workspaceId === s.workspaceId);
    return navigateToTarget({ workspaceId: s.workspaceId, viewId: record?.sessionId || "" });
  }

  /** The review agent's own terminal; the entry stays, it is the question and its button. */
  async function openReviewTrustTerminal(s: NotificationSession): Promise<boolean> {
    return navigateToTarget({ workspaceId: s.workspaceId, viewId: s.viewId.replace(/^review-trust:/u, "") });
  }

  async function jump(s: NotificationSession): Promise<boolean> {
    // The entry is the question itself: opening the tab that asked neither answers nor resolves it, and the dock
    // stays open so the buttons are still in reach.
    let navigated: boolean;
    if (s.category === "sandbox") {
      navigated = await jumpToSandboxRequest(s);
    } else if (s.category === "review-trust") {
      navigated = await openReviewTrustTerminal(s);
    } else {
      const target = resolveJumpTarget(s);
      navigated = await navigateToTarget(target, needsNotificationReview(s) ? s.events[0].id : undefined);
      if (navigated && target.pullRequestFocus) appStore.requestInboxPullRequestFocus(target.pullRequestFocus);
      if (navigated && target.reviewCommentFocus) appStore.requestReviewCommentFocus(target.reviewCommentFocus);

      // Connection-error notifications have no PR / review workspace to land on —
      // resolveJumpTarget routed us to the provider inbox above. Ask that inbox to
      // switch to its Connections tab and highlight the failing connection so the
      // click leads to the actual problem instead of the default PR list.
      if (navigated && s.meta?.kind === "connection-error" && s.meta?.connectionId) {
        appStore.requestInboxConnectionFocus(s.meta.provider || "", s.meta.connectionId);
      }
    }
    if (!navigated) return false;
    // A question still needs an answer at its source.
    if (!notifStore.pinned) notifStore.closePanel();
    return true;
  }

  return {
    resolveJumpTarget,
    navigateToTarget,
    openAutomation,
    reconcileReviewOperationResults,
    openReviewTrustTerminal,
    jump,
  };
}
